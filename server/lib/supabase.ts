import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { FilmRecord, LecteurDraft, SitemapEntryRecord } from '../types';

export function detectSupabaseKeyRole(
  key: string,
): 'service_role' | 'anon' | 'authenticated' | 'unknown' {
  const trimmed = key.trim();
  if (!trimmed) return 'unknown';
  if (trimmed.startsWith('sb_publishable_')) return 'anon';
  if (trimmed.startsWith('sb_secret_')) return 'service_role';

  const parts = trimmed.split('.');
  if (parts.length === 3 && parts[1]) {
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (payload.role === 'service_role') return 'service_role';
      if (payload.role === 'anon') return 'anon';
      if (payload.role === 'authenticated') return 'authenticated';
    } catch {
      return 'unknown';
    }
  }
  return 'unknown';
}

export function createSupabaseAdminClient(): SupabaseClient {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!url || !serviceKey) {
    throw new Error(
      'Variables manquantes : SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY doivent être définies dans l’environnement.',
    );
  }

  const keyRole = detectSupabaseKeyRole(serviceKey);
  if (keyRole === 'anon' || keyRole === 'authenticated') {
    throw new Error(
      `Clé Supabase invalide : SUPABASE_SERVICE_ROLE_KEY contient une clé publique (${keyRole}). Utilisez la clé secrète "service_role" (ou "sb_secret_...") dans Supabase → Project Settings → API.`,
    );
  }

  return createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

export function chunkUrlsForQuery(
  urls: string[],
  maxEncodedBytes = 3000,
  maxCount = 35,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const url of urls) {
    const encodedLen = encodeURIComponent(url).length + 3;
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + encodedLen > maxEncodedBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(url);
    currentBytes += encodedLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export async function upsertSitemapBatch(
  supabase: SupabaseClient,
  items: Array<{ loc: string; lastmod: string | null }>,
): Promise<{ inserted: number; updated: number; skippedUnchanged: number }> {
  if (items.length === 0) {
    return { inserted: 0, updated: 0, skippedUnchanged: 0 };
  }

  const dedupedMap = new Map<string, { loc: string; lastmod: string | null }>();
  for (const item of items) {
    const existing = dedupedMap.get(item.loc);
    if (!existing || (item.lastmod && (!existing.lastmod || item.lastmod > existing.lastmod))) {
      dedupedMap.set(item.loc, item);
    }
  }

  const urls = Array.from(dedupedMap.keys());
  const existingByUrl = new Map<string, { lastmod: string | null; status: string }>();

  // PostgREST envoie .in('url', ...) dans l'URL GET : découper par taille pour éviter HTTP 414/431 ("Request headers too large")
  for (const urlChunk of chunkUrlsForQuery(urls, 3000, 35)) {
    const { data: existingRows, error: selectError } = await supabase
      .from('sitemap_entries')
      .select('url, lastmod, status')
      .in('url', urlChunk);

    if (selectError) {
      const permHint = /permission denied/i.test(selectError.message)
        ? ' (Vérifiez que SUPABASE_SERVICE_ROLE_KEY est la clé "service_role"/"sb_secret_" et exécutez GRANT ALL ON TABLE public.films, public.lecteurs, public.sitemap_entries TO service_role; dans Supabase SQL Editor.)'
        : '';
      throw new Error(`Erreur lecture Supabase sitemap_entries : ${selectError.message}${permHint}`);
    }

    for (const row of existingRows ?? []) {
      existingByUrl.set(row.url, { lastmod: row.lastmod, status: row.status });
    }
  }

  const toUpsert: SitemapEntryRecord[] = [];
  let inserted = 0;
  let updated = 0;
  let skippedUnchanged = 0;

  for (const [url, item] of dedupedMap.entries()) {
    const prev = existingByUrl.get(url);
    if (!prev) {
      inserted += 1;
      toUpsert.push({
        url,
        lastmod: item.lastmod,
        status: 'pending',
        attempts: 0,
        last_error: null,
      });
      continue;
    }

    const prevTime = prev.lastmod ? Date.parse(prev.lastmod) : 0;
    const newTime = item.lastmod ? Date.parse(item.lastmod) : 0;
    const isNewer = newTime > 0 && newTime > prevTime;

    if (isNewer) {
      updated += 1;
      toUpsert.push({
        url,
        lastmod: item.lastmod,
        status: 'pending',
        attempts: 0,
        last_error: null,
      });
    } else {
      skippedUnchanged += 1;
    }
  }

  for (let i = 0; i < toUpsert.length; i += 250) {
    const chunk = toUpsert.slice(i, i + 250);
    const { error: upsertError } = await supabase
      .from('sitemap_entries')
      .upsert(chunk, { onConflict: 'url' });

    if (upsertError) {
      throw new Error(`Erreur upsert Supabase sitemap_entries : ${upsertError.message}`);
    }
  }

  return { inserted, updated, skippedUnchanged };
}

export async function insertDiscoveredEpisodeUrls(
  supabase: SupabaseClient,
  urls: string[],
): Promise<number> {
  if (urls.length === 0) return 0;
  const uniqueUrls = Array.from(new Set(urls));
  const payload = uniqueUrls.map((url) => ({
    url,
    lastmod: null,
    status: 'pending',
    attempts: 0,
    last_error: null,
  }));

  let insertedCount = 0;
  for (let i = 0; i < payload.length; i += 500) {
    const chunk = payload.slice(i, i + 500);
    const { error, count } = await supabase
      .from('sitemap_entries')
      .upsert(chunk, { onConflict: 'url', ignoreDuplicates: true, count: 'exact' });
    if (error) {
      throw new Error(`Erreur insertion épisodes découverts : ${error.message}`);
    }
    insertedCount += count ?? 0;
  }

  return insertedCount;
}

export async function persistFilmAndLecteurs(
  supabase: SupabaseClient,
  film: FilmRecord,
  lecteurs: LecteurDraft[],
): Promise<number> {
  const filmPayload = {
    media_type: film.media_type,
    titre: film.titre,
    titre_serie: film.titre_serie,
    saison: film.saison,
    episode: film.episode,
    code_episode: film.code_episode,
    annee: film.annee,
    slug: film.slug,
    cle_tri: film.cle_tri,
    tmdb_id: film.tmdb_id,
    poster_url: film.poster_url,
    synopsis: film.synopsis,
    url_source: film.url_source,
    lastmod: film.lastmod,
  };

  const { data: upsertedFilm, error: filmError } = await supabase
    .from('films')
    .upsert(filmPayload, { onConflict: 'url_source' })
    .select('id')
    .single();

  if (filmError || !upsertedFilm) {
    throw new Error(`Erreur upsert film (${film.url_source}) : ${filmError?.message ?? 'aucun ID'}`);
  }

  const filmId = upsertedFilm.id as number;

  if (lecteurs.length > 0) {
    const deduped = new Map<string, LecteurDraft>();
    for (const l of lecteurs) {
      if (!deduped.has(l.url_iframe)) {
        deduped.set(l.url_iframe, l);
      }
    }

    const now = new Date().toISOString();
    const rows = Array.from(deduped.values()).map((l) => ({
      film_id: filmId,
      nom_serveur: l.nom_serveur,
      fournisseur: l.fournisseur,
      langue: l.langue,
      qualite: l.qualite,
      url_iframe: l.url_iframe,
      statut: l.statut ?? 'actif',
      date_verification: now,
    }));

    const { error: lecteurError } = await supabase
      .from('lecteurs')
      .upsert(rows, { onConflict: 'film_id,url_iframe' });

    if (lecteurError) {
      throw new Error(`Erreur upsert lecteurs (${film.url_source}) : ${lecteurError.message}`);
    }
  }

  return filmId;
}

export async function sendAlertWebhook(title: string, details: Record<string, unknown>): Promise<void> {
  const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;

  try {
    const body = JSON.stringify({
      content: `**[MediaIndex Worker]** ${title}`,
      embeds: [
        {
          title,
          description: Object.entries(details)
            .map(([k, v]) => `**${k}**: ${String(v)}`)
            .join('\n'),
          color: 14431557,
          timestamp: new Date().toISOString(),
        },
      ],
    });

    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn('[Webhook] Échec notification:', err instanceof Error ? err.message : String(err));
  }
}

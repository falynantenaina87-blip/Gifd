import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { FilmRecord, LecteurDraft, SitemapEntryRecord } from '../types';
import { runPool } from './concurrency';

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

  // PostgREST envoie .in('url', ...) dans l'URL GET : découper par taille et paralléliser par 4
  const urlChunks = chunkUrlsForQuery(urls, 3000, 35);
  await runPool(urlChunks, 4, async (urlChunk) => {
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
  });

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

export async function persistFilmsAndLecteursBatch(
  supabase: SupabaseClient,
  entries: Array<{ film: FilmRecord; lecteurs: LecteurDraft[] }>,
): Promise<{ filmsSaved: number; lecteursSaved: number }> {
  if (entries.length === 0) {
    return { filmsSaved: 0, lecteursSaved: 0 };
  }

  // Dédupliquer par url_source dans le lot (PostgreSQL interdit deux fois la même clé dans un même ON CONFLICT)
  const dedupedBySource = new Map<string, { film: FilmRecord; lecteurs: LecteurDraft[] }>();
  for (const entry of entries) {
    dedupedBySource.set(entry.film.url_source, entry);
  }

  const uniqueEntries = Array.from(dedupedBySource.values());
  const filmPayloads = uniqueEntries.map(({ film }) => ({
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
  }));

  // Requête 1 : 1 seul POST batch pour tous les films du lot avec return=representation
  const { data: upsertedFilms, error: filmsErr } = await supabase
    .from('films')
    .upsert(filmPayloads, { onConflict: 'url_source' })
    .select('id, url_source');

  if (filmsErr || !upsertedFilms) {
    throw new Error(`Erreur batch upsert films (${uniqueEntries.length}) : ${filmsErr?.message ?? 'aucune donnée'}`);
  }

  const idBySourceUrl = new Map<string, number>();
  for (const row of upsertedFilms as Array<{ id: number; url_source: string }>) {
    idBySourceUrl.set(row.url_source, row.id);
  }

  const now = new Date().toISOString();
  const dedupedLecteurs = new Map<
    string,
    {
      film_id: number;
      nom_serveur: string;
      fournisseur: string;
      langue: string;
      qualite: string;
      url_iframe: string;
      statut: string;
      date_verification: string;
    }
  >();

  for (const { film, lecteurs } of uniqueEntries) {
    const filmId = idBySourceUrl.get(film.url_source);
    if (!filmId) continue;

    for (const l of lecteurs) {
      const compositeKey = `${filmId}::${l.url_iframe}`;
      if (!dedupedLecteurs.has(compositeKey)) {
        dedupedLecteurs.set(compositeKey, {
          film_id: filmId,
          nom_serveur: l.nom_serveur,
          fournisseur: l.fournisseur,
          langue: l.langue,
          qualite: l.qualite,
          url_iframe: l.url_iframe,
          statut: l.statut ?? 'actif',
          date_verification: now,
        });
      }
    }
  }

  // Requête 2 : POST batch pour tous les lecteurs du lot (par tranches de 200 max)
  const lecteurRows = Array.from(dedupedLecteurs.values());
  for (let i = 0; i < lecteurRows.length; i += 200) {
    const chunk = lecteurRows.slice(i, i + 200);
    const { error: lecteursErr } = await supabase
      .from('lecteurs')
      .upsert(chunk, { onConflict: 'film_id,url_iframe' });

    if (lecteursErr) {
      throw new Error(`Erreur batch upsert lecteurs (${chunk.length}) : ${lecteursErr.message}`);
    }
  }

  return {
    filmsSaved: upsertedFilms.length,
    lecteursSaved: lecteurRows.length,
  };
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

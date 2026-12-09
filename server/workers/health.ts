import 'dotenv/config';
import { DEFAULT_USER_AGENT } from '../extractor';
import { proxiedFetch } from '../lib/proxy-fetch';
import { validateExternalHttpUrl } from '../lib/ssrf';
import { createSupabaseAdminClient } from '../lib/supabase';

const DEAD_VIDEO_MARKERS = [
  'video deleted',
  'file was deleted',
  'file has been deleted',
  'no longer available',
  'this video does not exist',
  'video not found',
  '404 not found',
  'the file you are looking for could not be found',
  'copyright infringement',
];

function getArgValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function checkPlayerUrl(
  url: string,
  userAgent: string,
): Promise<{ alive: boolean; reason: string }> {
  try {
    validateExternalHttpUrl(url);
  } catch (err) {
    return { alive: false, reason: err instanceof Error ? err.message : 'URL invalide' };
  }

  const headers = {
    'User-Agent': userAgent,
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8',
  };

  try {
    const headRes = await proxiedFetch(url, {
      method: 'HEAD',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
    });

    if (headRes.status === 404 || headRes.status === 410) {
      return { alive: false, reason: `HTTP ${headRes.status}` };
    }

    // Beaucoup d'hébergeurs retournent HTTP 200 avec une page "Video deleted" -> GET léger
    const getRes = await proxiedFetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });

    if (getRes.status === 404 || getRes.status === 410) {
      return { alive: false, reason: `HTTP ${getRes.status}` };
    }

    const contentType = (getRes.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('text/plain')) {
      const text = (await getRes.text()).slice(0, 32768).toLowerCase();
      const matched = DEAD_VIDEO_MARKERS.find((m) => text.includes(m));
      if (matched) {
        return { alive: false, reason: `Contenu mort (${matched})` };
      }
    }

    return { alive: true, reason: `HTTP ${getRes.status}` };
  } catch (err) {
    // Un timeout temporaire ne doit pas marquer immédiatement un lecteur comme mort, on logge seulement
    return {
      alive: true,
      reason: `Incertain (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

async function runHealthCheck(): Promise<void> {
  const limitRaw = getArgValue('limit') ?? process.env.HEALTH_BATCH_LIMIT ?? '500';
  const batchLimit = Math.min(Math.max(Number.parseInt(limitRaw, 10) || 500, 1), 5000);
  const concurrency = Math.min(
    Math.max(Number.parseInt(process.env.CONCURRENCY ?? '15', 10) || 15, 1),
    30,
  );
  const userAgent = process.env.SOURCE_USER_AGENT ?? DEFAULT_USER_AGENT;
  const supabase = createSupabaseAdminClient();

  console.log(`[Health] Vérification de ${batchLimit} lecteur(s) actifs les plus anciens...`);

  const { data: lecteurs, error } = await supabase
    .from('lecteurs')
    .select('id, url_iframe')
    .eq('statut', 'actif')
    .order('date_verification', { ascending: true })
    .limit(batchLimit);

  if (error) {
    throw new Error(`Erreur lecture lecteurs : ${error.message}`);
  }

  if (!lecteurs || lecteurs.length === 0) {
    console.log('[Health] Aucun lecteur actif à vérifier.');
    return;
  }

  let cursor = 0;
  let checked = 0;
  let markedDead = 0;
  const deadIds: number[] = [];
  const aliveIds: number[] = [];

  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= lecteurs.length) break;

      const row = lecteurs[idx] as { id: number; url_iframe: string };
      const res = await checkPlayerUrl(row.url_iframe, userAgent);
      checked += 1;
      if (!res.alive) {
        markedDead += 1;
        deadIds.push(row.id);
        console.log(`[Health] MORT #${row.id} (${res.reason}) -> ${row.url_iframe}`);
      } else {
        aliveIds.push(row.id);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, lecteurs.length) }, () => worker()),
  );

  const nowIso = new Date().toISOString();

  for (let i = 0; i < deadIds.length; i += 200) {
    const chunk = deadIds.slice(i, i + 200);
    const { error: updateErr } = await supabase
      .from('lecteurs')
      .update({ statut: 'mort', date_verification: nowIso })
      .in('id', chunk);
    if (updateErr) {
      throw new Error(`Erreur mise à jour lecteurs morts : ${updateErr.message}`);
    }
  }

  for (let i = 0; i < aliveIds.length; i += 200) {
    const chunk = aliveIds.slice(i, i + 200);
    const { error: updateErr } = await supabase
      .from('lecteurs')
      .update({ date_verification: nowIso })
      .in('id', chunk);
    if (updateErr) {
      throw new Error(`Erreur rafraîchissement date_verification : ${updateErr.message}`);
    }
  }

  console.log(
    `[Health] Terminé. Vérifiés=${checked}, marqués_morts=${markedDead}, maintenus_actifs=${aliveIds.length}`,
  );
}

runHealthCheck().catch((err) => {
  console.error('[Health] Erreur fatale :', err instanceof Error ? err.message : err);
  process.exit(1);
});

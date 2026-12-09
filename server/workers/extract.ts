import 'dotenv/config';
import { extractMediaPage, PlaywrightPool } from '../extractor';
import {
  createSupabaseAdminClient,
  insertDiscoveredEpisodeUrls,
  persistFilmAndLecteurs,
  sendAlertWebhook,
} from '../lib/supabase';
import type { ExtractionResult, WorkerRuntimeConfig } from '../types';

function getArgValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

function loadConfig(): WorkerRuntimeConfig {
  const parseNum = (val: string | undefined, fallback: number, min: number, max: number): number => {
    const n = Number.parseInt(val ?? '', 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
  };

  const batchLimit = parseNum(getArgValue('batch-limit') ?? process.env.BATCH_LIMIT, 1500, 1, 20000);
  const maxDurationMinutes = parseNum(
    getArgValue('max-minutes') ?? process.env.MAX_DURATION_MINUTES,
    40,
    1,
    300,
  );
  const concurrency = parseNum(getArgValue('concurrency') ?? process.env.CONCURRENCY, 20, 1, 35);
  const pwRaw = (getArgValue('playwright-fallback') ?? process.env.PLAYWRIGHT_FALLBACK ?? 'true').toLowerCase();
  const playwrightFallback = pwRaw !== 'false' && pwRaw !== '0' && pwRaw !== 'no';

  return { batchLimit, maxDurationMinutes, concurrency, playwrightFallback };
}

interface PendingEntry {
  url: string;
  lastmod: string | null;
  attempts: number;
}

interface ProcessedOutcome {
  entry: PendingEntry;
  result: ExtractionResult;
}

async function flushResultsBatch(
  supabase: ReturnType<typeof createSupabaseAdminClient>,
  outcomes: ProcessedOutcome[],
): Promise<{ done: number; skipped: number; error: number; lecteursSaved: number; episodesAdded: number }> {
  let done = 0;
  let skipped = 0;
  let errorCount = 0;
  let lecteursSaved = 0;
  let episodesAdded = 0;

  const discoveredEpisodeSet = new Set<string>();
  const statusUpdates: Array<{
    url: string;
    status: 'done' | 'skipped' | 'error';
    attempts: number;
    last_error: string | null;
    scanned_at: string;
  }> = [];

  const nowIso = new Date().toISOString();

  for (const { entry, result } of outcomes) {
    for (const ep of result.discoveredEpisodes) {
      discoveredEpisodeSet.add(ep);
    }

    if (result.pageKind === 'serie_index') {
      skipped += 1;
      statusUpdates.push({
        url: entry.url,
        status: 'skipped',
        attempts: entry.attempts + 1,
        last_error: null,
        scanned_at: nowIso,
      });
      continue;
    }

    if (result.pageKind === 'error' || !result.film) {
      errorCount += 1;
      statusUpdates.push({
        url: entry.url,
        status: 'error',
        attempts: entry.attempts + 1,
        last_error: result.warnings.join(' | ') || result.blockedReason || 'Erreur extraction',
        scanned_at: nowIso,
      });
      continue;
    }

    try {
      await persistFilmAndLecteurs(supabase, result.film, result.lecteurs);
      lecteursSaved += result.lecteurs.length;
      done += 1;
      statusUpdates.push({
        url: entry.url,
        status: 'done',
        attempts: entry.attempts + 1,
        last_error: null,
        scanned_at: nowIso,
      });
    } catch (err) {
      errorCount += 1;
      statusUpdates.push({
        url: entry.url,
        status: 'error',
        attempts: entry.attempts + 1,
        last_error: err instanceof Error ? err.message : String(err),
        scanned_at: nowIso,
      });
    }
  }

  if (discoveredEpisodeSet.size > 0) {
    episodesAdded = await insertDiscoveredEpisodeUrls(supabase, Array.from(discoveredEpisodeSet));
  }

  if (statusUpdates.length > 0) {
    const { error } = await supabase
      .from('sitemap_entries')
      .upsert(statusUpdates, { onConflict: 'url' });

    if (error) {
      throw new Error(`Erreur mise à jour sitemap_entries : ${error.message}`);
    }
  }

  return { done, skipped, error: errorCount, lecteursSaved, episodesAdded };
}

async function runExtractionBatch(): Promise<void> {
  const config = loadConfig();
  const supabase = createSupabaseAdminClient();
  const startTime = Date.now();
  const deadlineMs = startTime + config.maxDurationMinutes * 60_000;

  console.log(
    `[Extract] Démarrage — batchLimit=${config.batchLimit}, maxMinutes=${config.maxDurationMinutes}, concurrency=${config.concurrency}, playwrightFallback=${config.playwrightFallback}`,
  );

  // Récupérer d'abord les URLs 'pending', puis compléter avec 'error' (< 3 tentatives)
  const { data: pendingRows, error: pendingErr } = await supabase
    .from('sitemap_entries')
    .select('url, lastmod, attempts')
    .eq('status', 'pending')
    .order('lastmod', { ascending: false, nullsFirst: false })
    .limit(config.batchLimit);

  if (pendingErr) {
    throw new Error(`Erreur requête sitemap_entries (pending) : ${pendingErr.message}`);
  }

  const queue: PendingEntry[] = [...(pendingRows ?? [])];

  if (queue.length < config.batchLimit) {
    const remaining = config.batchLimit - queue.length;
    const { data: retryRows, error: retryErr } = await supabase
      .from('sitemap_entries')
      .select('url, lastmod, attempts')
      .eq('status', 'error')
      .lt('attempts', 3)
      .order('lastmod', { ascending: false, nullsFirst: false })
      .limit(remaining);

    if (retryErr) {
      throw new Error(`Erreur requête sitemap_entries (retry) : ${retryErr.message}`);
    }
    queue.push(...(retryRows ?? []));
  }

  if (queue.length === 0) {
    console.log('[Extract] Aucune URL pending ou éligible au retry. Fin.');
    return;
  }

  console.log(`[Extract] ${queue.length} URL(s) à traiter.`);

  const pwPool = config.playwrightFallback ? new PlaywrightPool(Math.min(config.concurrency, 4)) : undefined;
  let cursor = 0;
  let consecutiveBlocks = 0;
  let circuitBroken = false;
  let timeLimitReached = false;

  const pendingOutcomes: ProcessedOutcome[] = [];
  let flushInProgress = Promise.resolve();

  const totals = {
    processed: 0,
    done: 0,
    skipped: 0,
    error: 0,
    lecteursSaved: 0,
    episodesAdded: 0,
  };

  const enqueueFlush = (force = false) => {
    if (!force && pendingOutcomes.length < 50) return;
    if (pendingOutcomes.length === 0) return;
    const chunk = pendingOutcomes.splice(0, 50);
    flushInProgress = flushInProgress.then(async () => {
      const stats = await flushResultsBatch(supabase, chunk);
      totals.done += stats.done;
      totals.skipped += stats.skipped;
      totals.error += stats.error;
      totals.lecteursSaved += stats.lecteursSaved;
      totals.episodesAdded += stats.episodesAdded;
      console.log(
        `[Extract] Lot enregistré (+${chunk.length}) | done=${totals.done}, skipped=${totals.skipped}, error=${totals.error}, lecteurs=${totals.lecteursSaved}, episodes_decouverts=${totals.episodesAdded}`,
      );
    });
  };

  const workerLoop = async () => {
    while (true) {
      if (circuitBroken) break;
      if (Date.now() >= deadlineMs) {
        timeLimitReached = true;
        break;
      }

      const idx = cursor;
      cursor += 1;
      if (idx >= queue.length) break;

      const entry = queue[idx];
      const result = await extractMediaPage(entry.url, {
        lastmod: entry.lastmod,
        playwrightFallback: config.playwrightFallback,
        playwrightPool: pwPool,
      });

      totals.processed += 1;

      if (
        result.blockedReason === 'cloudflare' ||
        result.blockedReason === 'forbidden' ||
        result.blockedReason === 'rate_limit'
      ) {
        consecutiveBlocks += 1;
        if (consecutiveBlocks > 10 && !circuitBroken) {
          circuitBroken = true;
          console.error(
            `[Extract] Coupe-circuit déclenché : ${consecutiveBlocks} blocages consécutifs (403/429/Cloudflare).`,
          );
        }
      } else {
        consecutiveBlocks = 0;
      }

      pendingOutcomes.push({ entry, result });
      if (pendingOutcomes.length >= 50) {
        enqueueFlush(false);
        await flushInProgress;
      }
    }
  };

  try {
    const workers = Array.from({ length: Math.min(config.concurrency, queue.length) }, () => workerLoop());
    await Promise.all(workers);

    while (pendingOutcomes.length > 0) {
      enqueueFlush(true);
      await flushInProgress;
    }

    if (circuitBroken) {
      await sendAlertWebhook('Coupe-circuit anti-blocage déclenché', {
        Raison: 'Plus de 10 erreurs 403 / 429 / Cloudflare consécutives',
        Traitees: totals.processed,
        Enregistrees: totals.done,
        Erreurs: totals.error,
      });
    } else if (timeLimitReached) {
      console.log(`[Extract] Arrêt propre à la limite temporelle (${config.maxDurationMinutes} min).`);
    }

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    console.log(
      `[Extract] Terminé en ${elapsedSec}s | traitées=${totals.processed}, done=${totals.done}, skipped=${totals.skipped}, error=${totals.error}, lecteurs=${totals.lecteursSaved}, épisodes=${totals.episodesAdded}`,
    );
  } finally {
    if (pwPool) {
      await pwPool.close();
    }
  }
}

runExtractionBatch().catch(async (err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[Extract] Erreur fatale :', message);
  await sendAlertWebhook('Échec critique worker:extract', { Erreur: message });
  process.exit(1);
});

import 'dotenv/config';
import { extractMediaPage, PlaywrightPool } from '../extractor';
import { selectShardEntries } from '../lib/concurrency';
import {
  classifyExtractionOutcome,
  formatZeroLecteurDiagnostics,
} from '../lib/extract-batch-helpers';
import {
  createSupabaseAdminClient,
  insertDiscoveredEpisodeUrls,
  persistFilmsAndLecteursBatch,
  sendAlertWebhook,
} from '../lib/supabase';
import { isSeriesOrAnimeUrl, parseBooleanFlag } from '../lib/url-filters';
import type { ExtractionResult, FilmRecord, LecteurDraft, WorkerRuntimeConfig } from '../types';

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
  const concurrency = parseNum(getArgValue('concurrency') ?? process.env.CONCURRENCY, 12, 1, 50);
  const playwrightFallback = parseBooleanFlag(
    getArgValue('playwright-fallback') ?? process.env.PLAYWRIGHT_FALLBACK,
    true,
  );
  const moviesOnly = parseBooleanFlag(
    getArgValue('movies-only') ?? process.env.MOVIES_ONLY,
    true,
  );
  const shardTotal = parseNum(getArgValue('shard-total') ?? process.env.SHARD_TOTAL, 1, 1, 64);
  const shardIndex = parseNum(
    getArgValue('shard-index') ?? process.env.SHARD_INDEX,
    0,
    0,
    shardTotal - 1,
  );

  return {
    batchLimit,
    maxDurationMinutes,
    concurrency,
    playwrightFallback,
    moviesOnly,
    shardIndex,
    shardTotal,
  };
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
  moviesOnly: boolean,
  diagState: { zeroLecteurLogged: number },
): Promise<{ done: number; skipped: number; error: number; lecteursSaved: number; episodesAdded: number }> {
  let done = 0;
  let skipped = 0;
  let errorCount = 0;
  let lecteursSaved = 0;
  let episodesAdded = 0;

  const discoveredUrlSet = new Set<string>();
  const statusUpdates: Array<{
    url: string;
    status: 'done' | 'skipped' | 'error' | 'pending';
    attempts: number;
    last_error: string | null;
    scanned_at: string;
  }> = [];

  const toPersist: Array<{
    entry: PendingEntry;
    film: FilmRecord;
    lecteurs: LecteurDraft[];
  }> = [];

  const nowIso = new Date().toISOString();

  for (const { entry, result } of outcomes) {
    if (!moviesOnly) {
      for (const ep of result.discoveredEpisodes) {
        discoveredUrlSet.add(ep);
      }
    }
    for (const movieUrl of result.discoveredMovies) {
      discoveredUrlSet.add(movieUrl);
    }

    const action = classifyExtractionOutcome(entry.url, result, moviesOnly);

    if (action.kind === 'skipped') {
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

    if (action.kind === 'error') {
      errorCount += 1;
      if (
        (result.pageKind === 'film' || result.pageKind === 'episode') &&
        result.lecteurs.length === 0 &&
        diagState.zeroLecteurLogged < 5
      ) {
        diagState.zeroLecteurLogged += 1;
        console.warn(formatZeroLecteurDiagnostics(result, diagState.zeroLecteurLogged));
      }

      const isTransientBlock =
        result.blockedReason === 'rate_limit' ||
        result.blockedReason === 'cloudflare' ||
        result.httpStatus === 429 ||
        result.httpStatus === 403;

      statusUpdates.push({
        url: entry.url,
        status: isTransientBlock ? 'pending' : 'error',
        attempts: isTransientBlock ? entry.attempts : entry.attempts + 1,
        last_error: action.lastError,
        scanned_at: nowIso,
      });
      continue;
    }

    toPersist.push({
      entry,
      film: result.film!,
      lecteurs: result.lecteurs,
    });
  }

  // Enregistrement batch en 2 requêtes Supabase pour tout le lot (au lieu de N+1 fiche par fiche)
  if (toPersist.length > 0) {
    try {
      const stats = await persistFilmsAndLecteursBatch(
        supabase,
        toPersist.map((p) => ({ film: p.film, lecteurs: p.lecteurs })),
      );
      done += toPersist.length;
      lecteursSaved += stats.lecteursSaved;
      for (const p of toPersist) {
        statusUpdates.push({
          url: p.entry.url,
          status: 'done',
          attempts: p.entry.attempts + 1,
          last_error: null,
          scanned_at: nowIso,
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      errorCount += toPersist.length;
      for (const p of toPersist) {
        statusUpdates.push({
          url: p.entry.url,
          status: 'error',
          attempts: p.entry.attempts + 1,
          last_error: errMsg,
          scanned_at: nowIso,
        });
      }
    }
  }

  const tasks: Array<Promise<void>> = [];

  if (discoveredUrlSet.size > 0) {
    tasks.push(
      insertDiscoveredEpisodeUrls(supabase, Array.from(discoveredUrlSet)).then((count) => {
        episodesAdded = count;
      }),
    );
  }

  if (statusUpdates.length > 0) {
    tasks.push(
      Promise.resolve(
        supabase.from('sitemap_entries').upsert(statusUpdates, { onConflict: 'url' }),
      ).then(({ error }) => {
        if (error) {
          throw new Error(`Erreur mise à jour sitemap_entries : ${error.message}`);
        }
      }),
    );
  }

  await Promise.all(tasks);

  return { done, skipped, error: errorCount, lecteursSaved, episodesAdded };
}

async function runExtractionBatch(): Promise<void> {
  const config = loadConfig();
  const supabase = createSupabaseAdminClient();
  const startTime = Date.now();
  const deadlineMs = startTime + config.maxDurationMinutes * 60_000;

  console.log(
    `[Extract] Démarrage — batchLimit=${config.batchLimit}, maxMinutes=${config.maxDurationMinutes}, concurrency=${config.concurrency}, playwrightFallback=${config.playwrightFallback}, moviesOnly=${config.moviesOnly}, shard=${config.shardIndex}/${config.shardTotal}`,
  );

  const pwPool = config.playwrightFallback
    ? new PlaywrightPool(Math.min(config.concurrency, 6))
    : undefined;

  const totals = {
    processed: 0,
    done: 0,
    skipped: 0,
    error: 0,
    lecteursSaved: 0,
    episodesAdded: 0,
  };

  const diagState = { zeroLecteurLogged: 0 };
  let timeLimitReached = false;

  try {
    while (Date.now() < deadlineMs && totals.processed < config.batchLimit) {
      const remainingForBatch = config.batchLimit - totals.processed;
      const fetchWindowLimit = Math.min(1000, remainingForBatch);

      // Récupérer d'abord les URLs 'pending', puis compléter avec 'error' (< 3 tentatives)
      const { data: pendingRows, error: pendingErr } = await supabase
        .from('sitemap_entries')
        .select('url, lastmod, attempts')
        .eq('status', 'pending')
        .order('lastmod', { ascending: false, nullsFirst: false })
        .limit(fetchWindowLimit);

      if (pendingErr) {
        throw new Error(`Erreur requête sitemap_entries (pending) : ${pendingErr.message}`);
      }

      const rawQueue: PendingEntry[] = [...(pendingRows ?? [])];

      if (rawQueue.length < fetchWindowLimit) {
        const remaining = fetchWindowLimit - rawQueue.length;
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
        rawQueue.push(...(retryRows ?? []));
      }

      const queue = selectShardEntries(rawQueue, config.shardIndex, config.shardTotal, fetchWindowLimit);

      if (queue.length === 0) {
        console.log('[Extract] Plus aucune URL pending ou éligible au retry. Catalogue à jour !');
        break;
      }

      console.log(
        `[Extract] Lot de ${queue.length} URL(s) récupéré (progression globale: ${totals.processed}/${config.batchLimit}).`,
      );

      let cursor = 0;
      let consecutiveBlocks = 0;
      let globalPauseUntil = 0;
      const pendingOutcomes: ProcessedOutcome[] = [];
      let flushInProgress = Promise.resolve();
      let inFlightFlushes = 0;

      const enqueueFlush = (force = false) => {
        if (!force && pendingOutcomes.length < 50) return;
        if (pendingOutcomes.length === 0) return;
        const chunk = pendingOutcomes.splice(0, 50);
        inFlightFlushes += 1;
        flushInProgress = flushInProgress.then(async () => {
          try {
            const stats = await flushResultsBatch(supabase, chunk, config.moviesOnly, diagState);
            totals.done += stats.done;
            totals.skipped += stats.skipped;
            totals.error += stats.error;
            totals.lecteursSaved += stats.lecteursSaved;
            totals.episodesAdded += stats.episodesAdded;
            console.log(
              `[Extract] Lot enregistré (+${chunk.length}) | done=${totals.done}, skipped=${totals.skipped}, error=${totals.error}, lecteurs=${totals.lecteursSaved}, urls_decouvertes=${totals.episodesAdded}`,
            );
          } finally {
            inFlightFlushes -= 1;
          }
        });
      };

      const workerLoop = async () => {
        while (true) {
          if (Date.now() >= deadlineMs) {
            timeLimitReached = true;
            break;
          }

          if (Date.now() < globalPauseUntil) {
            const waitMs = Math.max(globalPauseUntil - Date.now(), 200);
            await new Promise((r) => setTimeout(r, waitMs));
          }

          const idx = cursor;
          cursor += 1;
          if (idx >= queue.length) break;

          const entry = queue[idx];
          if (config.moviesOnly && isSeriesOrAnimeUrl(entry.url)) {
            totals.processed += 1;
            pendingOutcomes.push({
              entry,
              result: {
                url: entry.url,
                pageKind: 'ignored',
                levelUsed: 'none',
                httpStatus: null,
                blockedReason: null,
                film: null,
                lecteurs: [],
                discoveredEpisodes: [],
                discoveredMovies: [],
                hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
                apiCalls: [],
                warnings: ['Exclu par le mode MOVIES_ONLY'],
                durationMs: 0,
              },
            });
            if (pendingOutcomes.length >= 50) {
              enqueueFlush(false);
              if (inFlightFlushes >= 3) {
                await flushInProgress;
              }
            }
            continue;
          }

          const result = await extractMediaPage(entry.url, {
            lastmod: entry.lastmod,
            playwrightFallback: config.playwrightFallback,
            playwrightPool: pwPool,
          });

          totals.processed += 1;

          const isFatalPageBlock =
            result.httpStatus === 403 ||
            result.httpStatus === 429 ||
            result.httpStatus === 503 ||
            (result.blockedReason === 'cloudflare' && (result.httpStatus === null || result.httpStatus !== 200));

          if (isFatalPageBlock) {
            consecutiveBlocks += 1;
            if (consecutiveBlocks >= 6 && Date.now() >= globalPauseUntil) {
              globalPauseUntil = Date.now() + 60000;
              console.warn(
                `[Extract] Ralentissement Cloudflare/429 global détecté (${consecutiveBlocks} blocages consécutifs). Silence radio de 60s pour TOUS les workers pour réinitialiser la fenêtre Cloudflare...`,
              );
              consecutiveBlocks = 0;
            }
          } else if (result.httpStatus === 200) {
            consecutiveBlocks = 0;
          }

          // Pacing de courtoisie de 150ms par worker pour ne pas dépasser les quotas du pare-feu
          await new Promise((r) => setTimeout(r, 150));

          pendingOutcomes.push({ entry, result });
          if (pendingOutcomes.length >= 50) {
            enqueueFlush(false);
            if (inFlightFlushes >= 3) {
              await flushInProgress;
            }
          }
        }
      };

      const workers = Array.from({ length: Math.min(config.concurrency, queue.length) }, () => workerLoop());
      await Promise.all(workers);

      while (pendingOutcomes.length > 0) {
        enqueueFlush(true);
      }
      await flushInProgress;

      if (timeLimitReached) {
        console.log(`[Extract] Arrêt propre à la limite temporelle (${config.maxDurationMinutes} min).`);
        break;
      }
    }

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    console.log(
      `[Extract] Terminé en ${elapsedSec}s | traitées=${totals.processed}, done=${totals.done}, skipped=${totals.skipped}, error=${totals.error}, lecteurs=${totals.lecteursSaved}, urls_decouvertes=${totals.episodesAdded}`,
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

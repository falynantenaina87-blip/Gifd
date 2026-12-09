import type { ExtractionResult } from '../types';
import { isSeriesOrAnimeUrl } from './url-filters';

export type BatchOutcomeAction =
  | { kind: 'skipped'; lastError: string | null }
  | { kind: 'error'; lastError: string }
  | { kind: 'persist' };

export function buildZeroLecteurErrorSummary(result: ExtractionResult): string {
  const diag = result.diagnostics;
  const parts = [
    `HTTP=${result.httpStatus ?? 'null'}`,
    `tmdb=${result.hints.tmdb_id ?? 'null'}`,
    `pid=${result.hints.pid ?? 'null'}`,
  ];

  if (diag?.resolveStatus !== null && diag?.resolveStatus !== undefined) {
    parts.push(`resolve=HTTP ${diag.resolveStatus}`);
  } else {
    parts.push('resolve=non appelé');
  }

  if (diag?.playwrightTriggered) {
    parts.push(`pw=exécuté(${diag.capturedRequests.length} req)`);
  } else if (diag?.playwrightSkipReason) {
    parts.push(`pw=ignoré(${diag.playwrightSkipReason})`);
  }

  return `0 lecteur trouvé (${parts.join(', ')})`;
}

export function formatZeroLecteurDiagnostics(result: ExtractionResult, index: number): string {
  const diag = result.diagnostics;
  const lines = [
    `[Extract][Diag #${index}/5] 0 lecteur trouvé pour ${result.url}`,
    `  HTTP=${result.httpStatus ?? 'null'} | pageKind=${result.pageKind} | level=${result.levelUsed} | title=${JSON.stringify(diag?.htmlTitle ?? result.film?.titre ?? null)}`,
    `  Hints: tmdb_id=${result.hints.tmdb_id ?? 'null'}, pid=${result.hints.pid ?? 'null'}, tid=${result.hints.tid ?? 'null'}, type=${result.hints.type ?? 'null'}, playerButtons=${result.hints.playerButtonsCount}`,
    `  Resolve: url=${diag?.resolveUrl ?? 'non appelé'} | status=${diag?.resolveStatus ?? 'null'} | snippet=${JSON.stringify(diag?.resolveBodySnippet ?? null)}`,
    `  Playwright: triggered=${Boolean(diag?.playwrightTriggered)} | skipReason=${diag?.playwrightSkipReason ?? 'aucune'}`,
    `  Playwright capturedRequests (${diag?.capturedRequests.length ?? 0}): ${(diag?.capturedRequests ?? []).join(' | ') || 'aucune'}`,
  ];
  if (diag?.playerButtonsSample && diag.playerButtonsSample.length > 0) {
    lines.push(`  ButtonsSample: ${diag.playerButtonsSample.join(' | ')}`);
  }
  if (result.warnings.length > 0) {
    lines.push(`  Warnings: ${result.warnings.join(' | ')}`);
  }
  return lines.join('\n');
}

export function classifyExtractionOutcome(
  entryUrl: string,
  result: ExtractionResult,
  moviesOnly: boolean,
): BatchOutcomeAction {
  const isExcludedSeriesResult =
    moviesOnly &&
    (isSeriesOrAnimeUrl(entryUrl) ||
      result.pageKind === 'episode' ||
      result.pageKind === 'serie_index' ||
      result.pageKind === 'ignored' ||
      result.film?.media_type === 'serie' ||
      (result.film?.media_type === 'anime' &&
        (result.film.saison > 0 || result.film.episode > 0 || /\/anime[s]?\//i.test(entryUrl))));

  if (
    result.pageKind === 'serie_index' ||
    result.pageKind === 'saga_index' ||
    result.pageKind === 'ignored' ||
    isExcludedSeriesResult
  ) {
    return { kind: 'skipped', lastError: null };
  }

  if (result.pageKind === 'error' || !result.film) {
    return {
      kind: 'error',
      lastError: result.warnings.join(' | ') || result.blockedReason || 'Erreur extraction',
    };
  }

  if (result.lecteurs.length === 0) {
    return {
      kind: 'error',
      lastError: buildZeroLecteurErrorSummary(result),
    };
  }

  return { kind: 'persist' };
}

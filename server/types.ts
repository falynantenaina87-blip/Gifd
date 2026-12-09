export type MediaType = 'film' | 'serie' | 'anime';

export type LangueType = 'VF' | 'VOSTFR' | 'VFF' | 'VO' | 'Inconnue';

export type QualiteType = '1080p' | '720p' | '480p' | '360p' | 'HD' | 'Inconnue';

export type LecteurStatut = 'actif' | 'mort';

export type SitemapStatus = 'pending' | 'done' | 'error' | 'skipped';

export interface FilmRecord {
  id?: number;
  media_type: MediaType;
  titre: string;
  titre_serie: string | null;
  saison: number;
  episode: number;
  code_episode: string | null;
  annee: number | null;
  slug: string;
  cle_tri: string;
  tmdb_id: string | null;
  poster_url: string | null;
  synopsis: string | null;
  url_source: string;
  lastmod: string | null;
  date_ajout?: string;
}

export interface LecteurDraft {
  nom_serveur: string;
  fournisseur: string;
  langue: LangueType;
  qualite: QualiteType;
  url_iframe: string;
  statut?: LecteurStatut;
  source_step?: string;
  resolution_hops?: string[];
}

export interface LecteurRecord extends LecteurDraft {
  id?: number;
  film_id: number;
  statut: LecteurStatut;
  date_verification?: string;
}

export interface SitemapEntryRecord {
  url: string;
  lastmod: string | null;
  status: SitemapStatus;
  attempts: number;
  last_error: string | null;
  discovered_at?: string;
  scanned_at?: string | null;
}

export interface ApiCallTrace {
  method: 'GET' | 'POST' | 'PAGE' | 'PLAYWRIGHT';
  url: string;
  status: number | null;
  durationMs: number;
  note?: string;
}

export interface ExtractionContextHints {
  tmdb_id: string | null;
  pid: string | null;
  tid: string | null;
  type: 'movie' | 'tv' | null;
  nonce: string | null;
  playerButtonsCount: number;
}

export interface ExtractionDiagnostics {
  htmlTitle: string | null;
  resolveUrl: string | null;
  resolveStatus: number | null;
  resolveBodySnippet: string | null;
  playwrightTriggered: boolean;
  playwrightSkipReason: string | null;
  capturedRequests: string[];
  playerButtonsSample?: string[];
}

export interface ExtractionResult {
  url: string;
  pageKind: 'film' | 'episode' | 'serie_index' | 'saga_index' | 'ignored' | 'error';
  levelUsed: 'A' | 'B' | 'A+B' | 'none';
  httpStatus: number | null;
  blockedReason: 'cloudflare' | 'rate_limit' | 'forbidden' | 'not_found' | null;
  film: FilmRecord | null;
  lecteurs: LecteurDraft[];
  discoveredEpisodes: string[];
  discoveredMovies: string[];
  hints: ExtractionContextHints;
  apiCalls: ApiCallTrace[];
  warnings: string[];
  durationMs: number;
  diagnostics?: ExtractionDiagnostics;
}

export interface WorkerRuntimeConfig {
  batchLimit: number;
  maxDurationMinutes: number;
  concurrency: number;
  playwrightFallback: boolean;
  moviesOnly: boolean;
  shardIndex: number;
  shardTotal: number;
}

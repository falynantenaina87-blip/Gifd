import type { LangueType, MediaType, QualiteType } from '../types';

const IGNORED_SITEMAP_PATTERNS = [
  'page-sitemap',
  'static.xml',
  'category',
  'post_tag',
  'genre',
  'author',
  'users',
  'wp-sitemap-users',
  'wp-sitemap-taxonomies',
];

const EDITORIAL_PATH_PATTERNS = [
  '/category/',
  '/tag/',
  '/recherche/',
  '/search/',
  '/genre/',
  '/auteur/',
  '/author/',
  '/contact',
  '/mentions-legales',
  '/dmca',
  '/privacy',
  '/politique-de-confidentialite',
  '/wp-login',
  '/wp-admin',
  '/xfsearch/',
];

const IGNORED_PLAYER_DOMAINS_OR_KEYWORDS = [
  'challenges.cloudflare.com',
  'turnstile',
  'cdn-cgi/challenge-platform',
  'gid.js',
  'googletagmanager.com',
  'google-analytics.com',
  'googlesyndication.com',
  'doubleclick.net',
  'facebook.com/tr',
  'connect.facebook.net',
  'mc.yandex.ru',
  'popads.net',
  'propellerads',
  'exoclick',
  'adsterra',
  'histats.com',
  'scorecardresearch.com',
  'trailer',
  'bande-annonce',
  '/404',
];

const KNOWN_PROVIDERS: Array<{ match: RegExp; name: string }> = [
  { match: /vidmoly/i, name: 'Vidmoly' },
  { match: /uqload/i, name: 'Uqload' },
  { match: /vidoza/i, name: 'Vidoza' },
  { match: /\bvoe\b|voe\.sx/i, name: 'VOE' },
  { match: /streamtape/i, name: 'Streamtape' },
  { match: /filemoon/i, name: 'Filemoon' },
  { match: /dood(?:stream|cdn|\.)/i, name: 'DoodStream' },
  { match: /sibnet/i, name: 'Sibnet' },
  { match: /sendvid/i, name: 'Sendvid' },
  { match: /lulutv|lulustream|luluvdo/i, name: 'Lulustream' },
  { match: /ddstream/i, name: 'DdStream' },
  { match: /filelions/i, name: 'Filelions' },
  { match: /swish/i, name: 'Swish' },
  { match: /fembed|femax/i, name: 'Fembed' },
  { match: /netu|waaw|hqq/i, name: 'Netu' },
  { match: /mixdrop/i, name: 'Mixdrop' },
  { match: /upstream/i, name: 'Upstream' },
  { match: /streamwish|wishembed/i, name: 'Streamwish' },
  { match: /lecteurvideo/i, name: 'Lecteurvideo' },
  { match: /\/wp-json\/coflix\/v1\/hls|\.m3u8(\?|$)|\.mp4(\?|$)/i, name: 'Direct' },
];

const SERIES_OR_ANIME_SITEMAP_RE =
  /(?:^|[/_-])(?:series?|episodes?|animes?|saisons?|s-tv|tv|dorama|kdrama)(?:[/_.-]|$)/i;

const SERIES_OR_ANIME_PATH_RE =
  /\/(?:serie|series|episode|episodes|anime|animes|saison|saisons|s-tv|tv|dorama|kdrama)(?:\/|$)/i;

const EPISODE_SLUG_RE =
  /(?:^|[/_-])(?:s\d{1,3}[-_.]?e\d{1,4}|saison[-_]?\d+(?:[-_]episode[-_]\d+)?|season[-_]?\d+|episode[-_]\d+)(?:[/_.-]|$)/i;

const SAGA_OR_COLLECTION_PATH_RE = /\/(?:saga|sagas|collection|collections)(?:\/|$)/i;

export function parseBooleanFlag(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'no', 'non', 'off'].includes(normalized)) return false;
  if (['true', '1', 'yes', 'oui', 'on'].includes(normalized)) return true;
  return defaultValue;
}

const SERIES_OR_ANIME_SEGMENT_RE =
  /^(?:serie|series|episode|episodes|anime|animes|dessin-anime|dessins-animes|mangas?|saison|saisons|s-tv|tv|dorama|kdrama)(?:[-_].+)?$/i;

const MOVIE_CATEGORY_SEGMENT_RE = /^(?:film|films|movie|movies|saga|sagas|collection|collections)(?:[-_].+)?$/i;

export function isSeriesOrAnimeUrl(rawUrl: string): boolean {
  let pathname = rawUrl.toLowerCase();
  try {
    pathname = new URL(rawUrl).pathname.toLowerCase();
  } catch {
    // Fallback on raw lowercase string
  }
  if (SERIES_OR_ANIME_PATH_RE.test(pathname) || EPISODE_SLUG_RE.test(pathname)) {
    return true;
  }
  const segments = pathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const prevIsMovieCat = i > 0 && MOVIE_CATEGORY_SEGMENT_RE.test(segments[i - 1]!);
    if (!prevIsMovieCat && SERIES_OR_ANIME_SEGMENT_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

export function isSagaOrCollectionUrl(rawUrl: string): boolean {
  let pathname = rawUrl.toLowerCase();
  try {
    pathname = new URL(rawUrl).pathname.toLowerCase();
  } catch {
    // Fallback on raw lowercase string
  }
  return SAGA_OR_COLLECTION_PATH_RE.test(pathname);
}

export function shouldProcessSitemapUrl(sitemapUrl: string, moviesOnly = true): boolean {
  const lower = sitemapUrl.toLowerCase();
  if (IGNORED_SITEMAP_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return false;
  }
  if (moviesOnly && SERIES_OR_ANIME_SITEMAP_RE.test(lower)) {
    return false;
  }
  return true;
}

export function isEditorialOrIgnoredUrl(rawUrl: string, moviesOnly = false): boolean {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.toLowerCase();
    if (pathname === '' || pathname === '/') {
      return true;
    }
    if (/\.(?:jpg|jpeg|png|webp|gif|svg|css|js|xml|pdf|ico|woff2?)$/i.test(pathname)) {
      return true;
    }
    if (EDITORIAL_PATH_PATTERNS.some((p) => pathname.includes(p))) {
      return true;
    }
    const doParam = parsed.searchParams.get('do')?.toLowerCase();
    if (doParam === 'xfsearch' || doParam === 'search' || doParam === 'feedback') {
      return true;
    }
    if (moviesOnly && isSeriesOrAnimeUrl(rawUrl)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function isAllowedPlayerUrl(rawUrl: string, serverLabel = ''): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'about:blank' || trimmed.startsWith('javascript:') || trimmed.startsWith('data:')) {
    return false;
  }
  const combined = `${trimmed.toLowerCase()} ${serverLabel.toLowerCase()}`;
  if (IGNORED_PLAYER_DOMAINS_OR_KEYWORDS.some((kw) => combined.includes(kw))) {
    return false;
  }
  if (/youtube\.com\/embed|youtu\.be|image\.tmdb\.org/i.test(trimmed)) {
    return false;
  }
  if (/\.(?:jpg|jpeg|png|webp|gif|svg|css|ico)(?:\?|$)/i.test(trimmed)) {
    return false;
  }
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isWrapperUrl(rawUrl: string, sourceOrigin?: string): boolean {
  const lower = rawUrl.toLowerCase();
  if (
    lower.includes('embed.php') ||
    lower.includes('video.php') ||
    lower.includes('/protect/') ||
    lower.includes('/engine/ajax/') ||
    lower.includes('ajax_player.php') ||
    lower.includes('/wp-json/coflix/v1/play') ||
    lower.includes('admin-ajax.php')
  ) {
    return true;
  }
  if (sourceOrigin) {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.origin === sourceOrigin &&
        !lower.includes('/wp-json/coflix/v1/hls') &&
        !/\.(m3u8|mp4)(\?|$)/i.test(lower)
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function detectProvider(url: string, serverName = ''): string {
  const combined = `${url} ${serverName}`;
  for (const entry of KNOWN_PROVIDERS) {
    if (entry.match.test(combined)) {
      return entry.name;
    }
  }
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '');
    const main = host.split('.')[0];
    if (main) {
      return main.charAt(0).toUpperCase() + main.slice(1);
    }
  } catch {
    // fallback
  }
  return serverName.trim() || 'Inconnu';
}

export function normalizeLangue(raw: string | undefined | null): LangueType {
  const v = (raw ?? '').toUpperCase().trim();
  if (!v) return 'Inconnue';
  if (v.includes('VOSTFR') || v.includes('SUBFR') || v.includes('VOST')) return 'VOSTFR';
  if (v.includes('VFF') || v.includes('TRUEFRENCH')) return 'VFF';
  if (v.includes('VFQ') || /\bVF\b/.test(v) || v.includes('FRENCH') || v === 'FR') return 'VF';
  if (/\bVO\b/.test(v) || v.includes('ENGLISH') || v === 'EN') return 'VO';
  return 'Inconnue';
}

export function normalizeQualite(raw: string | undefined | null): QualiteType {
  const v = (raw ?? '').toUpperCase().trim();
  if (!v) return 'Inconnue';
  if (v.includes('1080') || v.includes('FHD')) return '1080p';
  if (v.includes('720')) return '720p';
  if (v.includes('480')) return '480p';
  if (v.includes('360')) return '360p';
  if (v.includes('HD') || v.includes('HDLIGHT') || v.includes('BLURAY') || v.includes('WEB')) return 'HD';
  return 'Inconnue';
}

export function inferMediaType(url: string, textCorpus = ''): MediaType {
  const lowerUrl = url.toLowerCase();
  const lowerCorpus = textCorpus.toLowerCase();
  if (
    lowerUrl.includes('/anime') ||
    lowerUrl.includes('/animes') ||
    lowerCorpus.includes('animation japonaise') ||
    /\banime\b/.test(lowerCorpus)
  ) {
    return 'anime';
  }
  if (
    lowerUrl.includes('/serie') ||
    lowerUrl.includes('/series') ||
    lowerUrl.includes('/s-tv') ||
    lowerUrl.includes('/episode') ||
    lowerUrl.includes('/saison') ||
    EPISODE_SLUG_RE.test(lowerUrl) ||
    /\bs[ée]rie\b/i.test(lowerCorpus) ||
    /\bsaison\s*\d+\b/i.test(lowerCorpus)
  ) {
    return 'serie';
  }
  return 'film';
}

export function buildSortKey(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^(le|la|les|l'|un|une|des|the|a|an)\s+/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeLastmod(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

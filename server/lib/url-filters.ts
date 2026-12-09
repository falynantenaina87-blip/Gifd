import type { LangueType, MediaType, QualiteType } from '../types';

const IGNORED_SITEMAP_PATTERNS = [
  'page-sitemap',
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
  { match: /lulustream|luluvdo/i, name: 'Lulustream' },
  { match: /fembed|femax/i, name: 'Fembed' },
  { match: /netu|waaw|hqq/i, name: 'Netu' },
  { match: /mixdrop/i, name: 'Mixdrop' },
  { match: /upstream/i, name: 'Upstream' },
  { match: /streamwish|wishembed/i, name: 'Streamwish' },
  { match: /lecteurvideo/i, name: 'Lecteurvideo' },
  { match: /\/wp-json\/coflix\/v1\/hls|\.m3u8(\?|$)|\.mp4(\?|$)/i, name: 'Direct' },
];

export function shouldProcessSitemapUrl(sitemapUrl: string): boolean {
  const lower = sitemapUrl.toLowerCase();
  return !IGNORED_SITEMAP_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function isEditorialOrIgnoredUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.toLowerCase();
    if (pathname === '' || pathname === '/') {
      return true;
    }
    if (/\.(?:jpg|jpeg|png|webp|gif|svg|css|js|xml|pdf|ico|woff2?)$/i.test(pathname)) {
      return true;
    }
    return EDITORIAL_PATH_PATTERNS.some((p) => pathname.includes(p));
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
  if (/youtube\.com\/embed|youtu\.be/i.test(trimmed)) {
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
    lowerUrl.includes('/episode') ||
    lowerUrl.includes('/saison')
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

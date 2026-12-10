import { isSeriesOrAnimeUrl, shouldProcessSitemapUrl } from './url-filters';

export function extractRobotsSitemaps(robotsTxt: string, baseOrigin: string): string[] {
  const results = new Set<string>();
  const lines = robotsTxt.split(/\r?\n/);

  for (const line of lines) {
    const cleaned = line.split('#')[0]?.trim() ?? '';
    const match = cleaned.match(/^sitemap\s*:\s*(.+)$/i);
    if (!match || !match[1]) continue;

    try {
      const resolved = new URL(match[1].trim(), baseOrigin).toString();
      if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
        results.add(resolved);
      }
    } catch {
      // Ignore malformed sitemap line
    }
  }

  return Array.from(results);
}

export function looksLikeXmlSitemap(sampleText: string, contentType = ''): boolean {
  const ct = contentType.toLowerCase();
  const trimmed = sampleText.trim().toLowerCase();

  if (
    trimmed.includes('<html') ||
    trimmed.includes('<!doctype html') ||
    trimmed.includes('just a moment...') ||
    trimmed.includes('un instant...') ||
    trimmed.includes('attention required! | cloudflare')
  ) {
    return false;
  }

  if (trimmed.includes('<sitemapindex') || trimmed.includes('<urlset')) {
    return true;
  }

  if (ct.includes('xml') && trimmed.startsWith('<?xml')) {
    return true;
  }

  return false;
}

export function buildCandidateSitemapUrls(
  baseUrl: URL,
  robotsSitemaps: string[],
  moviesOnly = true,
): string[] {
  const candidates = new Set<string>();
  const rawHref = baseUrl.toString();

  // Si SOURCE_BASE_URL pointe déjà directement vers un fichier .xml ou .xml.gz
  if (/\.xml(?:\.gz)?$/i.test(baseUrl.pathname)) {
    candidates.add(rawHref);
  }

  for (const r of robotsSitemaps) {
    if (shouldProcessSitemapUrl(r, moviesOnly)) {
      candidates.add(r);
    }
  }

  const origin = baseUrl.origin;
  const standardPaths = [
    '/sitemap_index.xml',
    '/sitemap.xml',
    '/wp-sitemap.xml',
    '/uploads/sitemap.xml',
    '/uploads/news1.xml',
    '/news1.xml',
    '/sitemap1.xml',
    '/sitemap_index.xml.gz',
    '/sitemap.xml.gz',
    '/movies-sitemap.xml',
    '/film-sitemap.xml',
    '/saga-sitemap.xml',
    '/post-sitemap.xml',
  ];

  for (const suffix of standardPaths) {
    const url = `${origin}${suffix}`;
    if (shouldProcessSitemapUrl(url, moviesOnly)) {
      candidates.add(url);
    }
  }

  return Array.from(candidates);
}

const MEDIA_LINK_HINT_RE =
  /\/(?:film|films|movie|movies|saga|sagas|collection|collections|serie|series|tv|anime|animes|episode|episodes|regarder|voir|streaming)\//i;

const DLE_MEDIA_HTML_RE = /\/\d{4,12}-[^/?#]+\.html$/i;

export function extractMediaLinksFromHtml(
  html: string,
  pageUrl: string,
  origin: string,
  options: { moviesOnly?: boolean } = {},
): { mediaUrls: string[]; nextPageUrls: string[] } {
  const moviesOnly = options.moviesOnly ?? false;
  const mediaUrls = new Set<string>();
  const nextPageUrls = new Set<string>();

  const hrefRegex = /<a\b[^>]*href=['"]([^'"#]+)['"][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRegex.exec(html)) !== null) {
    const rawHref = m[1].trim();
    if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) {
      continue;
    }

    let abs: URL;
    try {
      abs = new URL(rawHref, pageUrl);
    } catch {
      continue;
    }

    if (abs.origin !== origin) continue;
    const cleanUrl = `${abs.origin}${abs.pathname}${abs.search}`;
    const lowerPath = abs.pathname.toLowerCase();

    if (moviesOnly && isSeriesOrAnimeUrl(cleanUrl)) {
      continue;
    }

    const isPagination =
      /\/page\/\d+\/?$/i.test(lowerPath) ||
      /^\d+$/.test(abs.searchParams.get('cstart') ?? '');
    if (isPagination) {
      nextPageUrls.add(cleanUrl);
      continue;
    }

    const isDleNewsIdUrl = /^\d{1,12}$/.test(abs.searchParams.get('newsid') ?? '');
    if (
      (MEDIA_LINK_HINT_RE.test(lowerPath) ||
        DLE_MEDIA_HTML_RE.test(lowerPath) ||
        isDleNewsIdUrl) &&
      !/^\/(?:films|movies|sagas|collections|series|animes|episodes)\/?$/i.test(lowerPath)
    ) {
      mediaUrls.add(cleanUrl);
    }
  }

  return {
    mediaUrls: Array.from(mediaUrls),
    nextPageUrls: Array.from(nextPageUrls),
  };
}

export function extractWpRestUrls(payload: unknown): Array<{ loc: string; lastmod: string | null }> {
  if (!Array.isArray(payload)) return [];
  const results: Array<{ loc: string; lastmod: string | null }> = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const link = typeof rec.link === 'string' ? rec.link.trim() : '';
    if (!link.startsWith('http')) continue;
    const rawDate =
      (typeof rec.modified_gmt === 'string' && rec.modified_gmt) ||
      (typeof rec.modified === 'string' && rec.modified) ||
      null;
    let lastmod: string | null = null;
    if (rawDate) {
      const d = new Date(rawDate.endsWith('Z') ? rawDate : `${rawDate}Z`);
      if (!Number.isNaN(d.getTime())) lastmod = d.toISOString();
    }
    results.push({ loc: link, lastmod });
  }
  return results;
}


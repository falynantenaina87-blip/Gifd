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

export function buildCandidateSitemapUrls(baseUrl: URL, robotsSitemaps: string[]): string[] {
  const candidates = new Set<string>();
  const rawHref = baseUrl.toString();

  // Si SOURCE_BASE_URL pointe déjà directement vers un fichier .xml ou .xml.gz
  if (/\.xml(?:\.gz)?$/i.test(baseUrl.pathname)) {
    candidates.add(rawHref);
  }

  for (const r of robotsSitemaps) {
    candidates.add(r);
  }

  const origin = baseUrl.origin;
  const standardPaths = [
    '/sitemap_index.xml',
    '/sitemap.xml',
    '/wp-sitemap.xml',
    '/sitemap_index.xml.gz',
    '/sitemap.xml.gz',
    '/movies-sitemap.xml',
    '/post-sitemap.xml',
  ];

  for (const suffix of standardPaths) {
    candidates.add(`${origin}${suffix}`);
  }

  return Array.from(candidates);
}

import 'dotenv/config';
import { DEFAULT_USER_AGENT } from '../extractor';
import { validateExternalHttpUrl } from '../lib/ssrf';
import { createSupabaseAdminClient, upsertSitemapBatch } from '../lib/supabase';
import { isEditorialOrIgnoredUrl, shouldProcessSitemapUrl } from '../lib/url-filters';
import { parseSitemapStream } from '../lib/xml-stream';

function getCliArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function fetchXmlStream(url: string, cookie: string, userAgent: string): Promise<Response | null> {
  validateExternalHttpUrl(url);
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8',
    Accept: 'application/xml,text/xml,*/*;q=0.8',
  };
  if (cookie.trim()) {
    headers.Cookie = cookie.trim();
  }

  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok || !res.body) {
    return null;
  }
  return res;
}

function getXmlStreamFromResponse(url: string, res: Response): ReadableStream<Uint8Array> | null {
  if (!res.body) return null;
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const isRawGzip =
    (url.toLowerCase().endsWith('.gz') || contentType.includes('application/x-gzip') || contentType.includes('application/gzip')) &&
    !res.headers.get('content-encoding');

  if (isRawGzip && typeof DecompressionStream !== 'undefined') {
    return res.body.pipeThrough(new DecompressionStream('gzip'));
  }
  return res.body;
}

async function runSitemapDiscovery(): Promise<void> {
  const rawBaseUrl = (getCliArg('base-url') || process.env.SOURCE_BASE_URL || '').trim();
  if (!rawBaseUrl) {
    throw new Error('SOURCE_BASE_URL (ou --base-url=...) est requis.');
  }

  const baseUrl = validateExternalHttpUrl(rawBaseUrl);
  const origin = baseUrl.origin;
  const cookie = process.env.SOURCE_COOKIE ?? '';
  const userAgent = process.env.SOURCE_USER_AGENT ?? DEFAULT_USER_AGENT;
  const supabase = createSupabaseAdminClient();

  const candidateIndexPaths = ['/sitemap_index.xml', '/sitemap.xml', '/wp-sitemap.xml'];
  let rootResponse: Response | null = null;
  let rootSitemapUrl = '';

  for (const pathSuffix of candidateIndexPaths) {
    const candidate = `${origin}${pathSuffix}`;
    console.log(`[Sitemap] Tentative de lecture : ${candidate}`);
    rootResponse = await fetchXmlStream(candidate, cookie, userAgent);
    if (rootResponse) {
      rootSitemapUrl = candidate;
      break;
    }
  }

  const rootBody = rootResponse ? getXmlStreamFromResponse(rootSitemapUrl, rootResponse) : null;
  if (!rootResponse || !rootBody) {
    throw new Error(`Aucun sitemap valide trouvé sur ${origin} (${candidateIndexPaths.join(', ')})`);
  }

  console.log(`[Sitemap] Sitemap racine détecté : ${rootSitemapUrl}`);
  const rootParsed = await parseSitemapStream(rootBody);

  const childSitemaps: string[] = [];
  const directItems: Array<{ loc: string; lastmod: string | null }> = [];

  if (rootParsed.kind === 'index') {
    for (const item of rootParsed.items) {
      if (shouldProcessSitemapUrl(item.loc)) {
        childSitemaps.push(item.loc);
      } else {
        console.log(`[Sitemap] Ignoré (non-média) : ${item.loc}`);
      }
    }
  } else {
    for (const item of rootParsed.items) {
      if (!isEditorialOrIgnoredUrl(item.loc)) {
        directItems.push(item);
      }
    }
  }

  let totalDiscovered = 0;
  let totalInserted = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;

  const flushBatch = async (batch: Array<{ loc: string; lastmod: string | null }>) => {
    if (batch.length === 0) return;
    const stats = await upsertSitemapBatch(supabase, batch);
    totalInserted += stats.inserted;
    totalUpdated += stats.updated;
    totalSkipped += stats.skippedUnchanged;
    totalDiscovered += batch.length;
  };

  // Si le sitemap racine était directement un urlset
  for (let i = 0; i < directItems.length; i += 500) {
    await flushBatch(directItems.slice(i, i + 500));
  }

  // Traiter chaque sitemap enfant en streaming avec lots de 500
  for (const childUrl of childSitemaps) {
    console.log(`[Sitemap] Streaming de : ${childUrl}`);
    const childRes = await fetchXmlStream(childUrl, cookie, userAgent);
    const childBody = childRes ? getXmlStreamFromResponse(childUrl, childRes) : null;
    if (!childRes || !childBody) {
      console.warn(`[Sitemap] Impossible de lire ${childUrl}, ignoré.`);
      continue;
    }

    let buffer: Array<{ loc: string; lastmod: string | null }> = [];
    await parseSitemapStream(childBody, async (item, kind) => {
      if (kind !== 'urlset') return;
      if (isEditorialOrIgnoredUrl(item.loc)) return;

      buffer.push(item);
      if (buffer.length >= 500) {
        const chunk = buffer;
        buffer = [];
        await flushBatch(chunk);
      }
    });

    if (buffer.length > 0) {
      await flushBatch(buffer);
    }
  }

  console.log(
    `[Sitemap] Terminé. URLs traitées=${totalDiscovered}, nouvelles=${totalInserted}, mises_a_jour=${totalUpdated}, inchangees=${totalSkipped}`,
  );
}

runSitemapDiscovery().catch((err) => {
  console.error('[Sitemap] Erreur fatale :', err instanceof Error ? err.message : err);
  process.exit(1);
});

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DEFAULT_USER_AGENT, PlaywrightPool, sanitizeCookieHeader } from '../extractor';
import { runPool } from '../lib/concurrency';
import { detectCloudflareChallenge } from '../lib/metadata-parser';
import { formatFetchError, parseProxyList, proxiedFetch, redactProxyUrl } from '../lib/proxy-fetch';
import {
  buildCandidateSitemapUrls,
  extractMediaLinksFromHtml,
  extractRobotsSitemaps,
  extractWpRestUrls,
  looksLikeXmlSitemap,
} from '../lib/sitemap-helpers';
import { validateExternalHttpUrl } from '../lib/ssrf';
import {
  createSupabaseAdminClient,
  sendAlertWebhook,
  upsertSitemapBatch,
} from '../lib/supabase';
import {
  isEditorialOrIgnoredUrl,
  parseBooleanFlag,
  shouldProcessSitemapUrl,
} from '../lib/url-filters';
import {
  type ParsedSitemapResult,
  parseSitemapStream,
  parseSitemapString,
} from '../lib/xml-stream';

function getCliArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

interface HttpAttemptResult {
  ok: boolean;
  status: number | null;
  serverHeader: string;
  contentType: string;
  blockedByCloudflare: boolean;
  diagnostic: string;
  stream: ReadableStream<Uint8Array> | null;
  parsedText?: string;
}

function getXmlStreamFromResponse(url: string, res: Response): ReadableStream<Uint8Array> | null {
  if (!res.body) return null;
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const isRawGzip =
    (url.toLowerCase().endsWith('.gz') ||
      contentType.includes('application/x-gzip') ||
      contentType.includes('application/gzip')) &&
    !res.headers.get('content-encoding');

  if (isRawGzip && typeof DecompressionStream !== 'undefined') {
    return res.body.pipeThrough(new DecompressionStream('gzip'));
  }
  return res.body;
}

async function fetchHttpText(
  url: string,
  origin: string,
  cookie: string,
  userAgent: string,
): Promise<{ ok: boolean; status: number | null; body: string; diagnostic: string }> {
  validateExternalHttpUrl(url);
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    Accept: 'text/plain,application/xml,text/xml,*/*;q=0.8',
    Referer: `${origin}/`,
    'Cache-Control': 'no-cache',
  };
  const cleanCookie = sanitizeCookieHeader(cookie);
  if (cleanCookie) {
    headers.Cookie = cleanCookie;
  }

  try {
    const res = await proxiedFetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const serverHeader = res.headers.get('server') ?? '';
    const body = await res.text();
    if (!res.ok) {
      const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 140);
      return {
        ok: false,
        status: res.status,
        body,
        diagnostic: `HTTP ${res.status}${serverHeader ? ` (${serverHeader})` : ''}${snippet ? ` : ${snippet}` : ''}`,
      };
    }
    return { ok: true, status: res.status, body, diagnostic: `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      status: null,
      body: '',
      diagnostic: `Erreur réseau : ${formatFetchError(err)}`,
    };
  }
}

async function tryFetchXmlHttp(
  url: string,
  origin: string,
  cookie: string,
  userAgent: string,
): Promise<HttpAttemptResult> {
  validateExternalHttpUrl(url);
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    Accept: 'application/xml,text/xml,application/xhtml+xml,*/*;q=0.8',
    Referer: `${origin}/`,
    'Cache-Control': 'no-cache',
  };
  const cleanCookie = sanitizeCookieHeader(cookie);
  if (cleanCookie) {
    headers.Cookie = cleanCookie;
  }

  let res: Response;
  try {
    res = await proxiedFetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    return {
      ok: false,
      status: null,
      serverHeader: '',
      contentType: '',
      blockedByCloudflare: false,
      diagnostic: `Erreur réseau : ${formatFetchError(err)}`,
      stream: null,
    };
  }

  const serverHeader = res.headers.get('server') ?? '';
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const snippet = errBody.replace(/\s+/g, ' ').trim().slice(0, 140);
    const blockedByCloudflare =
      detectCloudflareChallenge(errBody, res.status) ||
      serverHeader.toLowerCase().includes('cloudflare');

    return {
      ok: false,
      status: res.status,
      serverHeader,
      contentType,
      blockedByCloudflare,
      diagnostic: `HTTP ${res.status}${serverHeader ? ` (${serverHeader})` : ''}${snippet ? ` : ${snippet}` : ''}`,
      stream: null,
    };
  }

  // Si ce n'est pas un .gz, vérifier un premier aperçu texte pour éviter d'accepter une page HTML de challenge
  const isGzip =
    url.toLowerCase().endsWith('.gz') ||
    contentType.includes('application/x-gzip') ||
    contentType.includes('application/gzip');

  if (!isGzip) {
    const text = await res.text();
    if (!looksLikeXmlSitemap(text, contentType)) {
      const blockedByCloudflare =
        detectCloudflareChallenge(text, res.status) ||
        serverHeader.toLowerCase().includes('cloudflare');
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      return {
        ok: false,
        status: res.status,
        serverHeader,
        contentType,
        blockedByCloudflare,
        diagnostic: `HTTP ${res.status} non-XML (${contentType || 'unknown'})${snippet ? ` : ${snippet}` : ''}`,
        stream: null,
      };
    }

    return {
      ok: true,
      status: res.status,
      serverHeader,
      contentType,
      blockedByCloudflare: false,
      diagnostic: `HTTP ${res.status}`,
      stream: null,
      parsedText: text,
    };
  }

  return {
    ok: true,
    status: res.status,
    serverHeader,
    contentType,
    blockedByCloudflare: false,
    diagnostic: `HTTP ${res.status} (gzip)`,
    stream: getXmlStreamFromResponse(url, res),
  };
}

async function waitForPlaywrightCloudflare(
  page: import('playwright').Page,
  getStatus: () => number | null,
  maxWaitMs = 12_000,
): Promise<{ html: string; status: number | null }> {
  let html = await page.content().catch(() => '');
  let status = getStatus();
  if (!detectCloudflareChallenge(html, status)) {
    return { html, status };
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    status = getStatus();
    html = await page.content().catch(() => '');
    if (looksLikeXmlSitemap(html) || !detectCloudflareChallenge(html, null)) {
      break;
    }
  }
  return { html, status: getStatus() };
}

async function mergeContextClearanceCookie(
  context: import('playwright').BrowserContext,
  url: string,
  currentCookie: string,
): Promise<string> {
  try {
    const cookies = await context.cookies(url);
    const clearance = cookies.find((c) => c.name === 'cf_clearance' && c.value);
    if (!clearance) return currentCookie;
    const parts = currentCookie
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p && !p.toLowerCase().startsWith('cf_clearance='));
    parts.push(`cf_clearance=${clearance.value}`);
    return parts.join('; ');
  } catch {
    return currentCookie;
  }
}

async function tryFetchXmlPlaywright(
  pool: PlaywrightPool,
  url: string,
  cookie: string,
  userAgent: string,
): Promise<{ ok: boolean; xmlText: string; diagnostic: string; updatedCookie?: string }> {
  validateExternalHttpUrl(url);
  try {
    return await pool.withPage(
      url,
      cookie,
      userAgent,
      async (page, context) => {
        let latestStatus: number | null = null;
        page.on('response', (res) => {
          try {
            if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
              latestStatus = res.status();
            }
          } catch {
            // ignore
          }
        });

        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (latestStatus === null && response) {
          latestStatus = response.status();
        }
        const rawBuffer = response ? await response.body().catch(() => null) : null;

        if (url.toLowerCase().endsWith('.gz') && rawBuffer) {
          try {
            const unzipped = gunzipSync(rawBuffer).toString('utf8');
            if (looksLikeXmlSitemap(unzipped)) {
              return {
                ok: true,
                xmlText: unzipped,
                diagnostic: `Playwright HTTP ${latestStatus ?? 200} (gzip)`,
              };
            }
          } catch {
            // Fall through to text inspection
          }
        }

        let bodyText = rawBuffer ? rawBuffer.toString('utf8') : await page.content();

        // Si challenge JS Cloudflare temporaire, attendre la redirection/auto-refresh en suivant le nouveau statut
        if (detectCloudflareChallenge(bodyText, latestStatus)) {
          const resolved = await waitForPlaywrightCloudflare(page, () => latestStatus);
          bodyText = resolved.html;
          latestStatus = resolved.status;
        }

        const updatedCookie = await mergeContextClearanceCookie(context, url, cookie);

        if (looksLikeXmlSitemap(bodyText)) {
          return {
            ok: true,
            xmlText: bodyText,
            diagnostic: `Playwright HTTP ${latestStatus ?? 200}`,
            updatedCookie,
          };
        }

        // Certains navigateurs enveloppent le XML dans un arbre HTML (#webkit-xml-viewer-source-xml)
        const extractedXml = await page
          .evaluate(() => {
            const viewer = document.querySelector('#webkit-xml-viewer-source-xml');
            if (viewer) return viewer.innerHTML;
            return document.body?.innerText ?? '';
          })
          .catch(() => '');

        if (looksLikeXmlSitemap(extractedXml)) {
          return {
            ok: true,
            xmlText: extractedXml,
            diagnostic: `Playwright XML Viewer (${latestStatus ?? 200})`,
            updatedCookie,
          };
        }

        const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 140);
        return {
          ok: false,
          xmlText: '',
          diagnostic: `Playwright HTTP ${latestStatus ?? 'N/A'}${snippet ? ` : ${snippet}` : ''}`,
          updatedCookie,
        };
      },
      { allowAssets: true },
    );
  } catch (err) {
    return {
      ok: false,
      xmlText: '',
      diagnostic: `Playwright erreur : ${formatFetchError(err)}`,
    };
  }
}

function isPlaywrightTransportError(diagnostic: string): boolean {
  const lower = diagnostic.toLowerCase();
  return (
    lower.includes('err_tunnel_connection_failed') ||
    lower.includes('err_proxy_connection_failed') ||
    lower.includes('err_socks_connection_failed') ||
    lower.includes('err_name_not_resolved') ||
    lower.includes('err_connection_refused') ||
    lower.includes('err_connection_timed_out') ||
    lower.includes('err_address_unreachable') ||
    lower.includes('err_internet_disconnected')
  );
}

async function tryFetchHtmlPlaywright(
  pool: PlaywrightPool,
  url: string,
  cookie: string,
  userAgent: string,
): Promise<{ ok: boolean; body: string; diagnostic: string; updatedCookie?: string }> {
  validateExternalHttpUrl(url);
  try {
    return await pool.withPage(
      url,
      cookie,
      userAgent,
      async (page, context) => {
        let latestStatus: number | null = null;
        page.on('response', (res) => {
          try {
            if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
              latestStatus = res.status();
            }
          } catch {
            // ignore
          }
        });

        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (latestStatus === null && response) {
          latestStatus = response.status();
        }
        let html = await page.content();
        if (detectCloudflareChallenge(html, latestStatus)) {
          const resolved = await waitForPlaywrightCloudflare(page, () => latestStatus);
          html = resolved.html;
          latestStatus = resolved.status;
        }
        const updatedCookie = await mergeContextClearanceCookie(context, url, cookie);
        if (
          latestStatus !== null &&
          latestStatus >= 200 &&
          latestStatus < 400 &&
          !detectCloudflareChallenge(html, latestStatus)
        ) {
          return {
            ok: true,
            body: html,
            diagnostic: `Playwright HTTP ${latestStatus}`,
            updatedCookie,
          };
        }
        const snippet = html.replace(/\s+/g, ' ').trim().slice(0, 140);
        return {
          ok: false,
          body: '',
          diagnostic: `Playwright HTTP ${latestStatus ?? 'N/A'}${snippet ? ` : ${snippet}` : ''}`,
          updatedCookie,
        };
      },
      { allowAssets: true },
    );
  } catch (err) {
    return {
      ok: false,
      body: '',
      diagnostic: `Playwright erreur : ${formatFetchError(err)}`,
    };
  }
}

async function runSitemapDiscovery(): Promise<void> {
  const localFileArg = (getCliArg('file') || process.env.SITEMAP_FILE || '').trim();
  const moviesOnly = parseBooleanFlag(getCliArg('movies-only') ?? process.env.MOVIES_ONLY, true);
  const rawConc = Number.parseInt(getCliArg('concurrency') ?? process.env.CONCURRENCY ?? '8', 10);
  const concurrency = Math.min(Math.max(Number.isFinite(rawConc) ? rawConc : 8, 1), 15);
  console.log(
    `[Sitemap] Mode MOVIES_ONLY=${moviesOnly}, concurrency=${concurrency} (${moviesOnly ? 'films longs métrages & sagas uniquement, séries/animés exclus' : 'catalogue complet'})`,
  );
  const supabase = createSupabaseAdminClient();

  if (localFileArg) {
    const rawInputs = localFileArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const filesToImport: string[] = [];

    for (const relPath of rawInputs) {
      const resolved = path.resolve(process.cwd(), relPath);
      if (!fs.existsSync(resolved)) {
        throw new Error(`Fichier ou dossier sitemap introuvable : ${resolved}`);
      }
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        const entries = fs
          .readdirSync(resolved)
          .filter((name) => /\.xml(?:\.gz)?$/i.test(name))
          .sort()
          .map((name) => path.join(resolved, name));
        filesToImport.push(...entries);
      } else {
        filesToImport.push(resolved);
      }
    }

    if (filesToImport.length === 0) {
      throw new Error(`Aucun fichier .xml ou .xml.gz trouvé dans : ${localFileArg}`);
    }

    let totalUrls = 0;
    let totalInserted = 0;
    let totalUpdated = 0;
    let totalSkipped = 0;

    for (const filePath of filesToImport) {
      const rawBuf = fs.readFileSync(filePath);
      const xmlText = filePath.toLowerCase().endsWith('.gz')
        ? gunzipSync(rawBuf).toString('utf8')
        : rawBuf.toString('utf8');

      const parsed = await parseSitemapString(xmlText);
      if (parsed.kind === 'index') {
        const childExamples = parsed.items
          .filter((i) => shouldProcessSitemapUrl(i.loc, moviesOnly))
          .slice(0, 5)
          .map((i) => i.loc)
          .join(', ');
        if (filesToImport.length === 1) {
          throw new Error(
            `Le fichier ${path.basename(filePath)} est un <sitemapindex> (liste d'autres sitemaps), pas une liste de films. ` +
              `Téléchargez directement les sous-sitemaps (ex: ${childExamples || 'post-sitemap.xml, movies-sitemap.xml'}) et importez-les.`,
          );
        }
        console.log(
          `[Sitemap] Fichier index ignoré (${path.basename(filePath)}) car d'autres fichiers XML sont fournis.`,
        );
        continue;
      }

      const items = parsed.items.filter((i) => !isEditorialOrIgnoredUrl(i.loc, moviesOnly));
      totalUrls += items.length;
      for (let i = 0; i < items.length; i += 500) {
        const stats = await upsertSitemapBatch(supabase, items.slice(i, i + 500));
        totalInserted += stats.inserted;
        totalUpdated += stats.updated;
        totalSkipped += stats.skippedUnchanged;
      }
    }

    console.log(
      `[Sitemap] Import local (${localFileArg}) terminé (${filesToImport.length} fichier(s)). URLs=${totalUrls}, nouvelles=${totalInserted}, mises_a_jour=${totalUpdated}, inchangees=${totalSkipped}`,
    );
    return;
  }

  const rawBaseUrl = (getCliArg('base-url') || process.env.SOURCE_BASE_URL || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
  if (!rawBaseUrl) {
    throw new Error('SOURCE_BASE_URL (ou --base-url=...) est requis.');
  }

  const baseUrl = validateExternalHttpUrl(rawBaseUrl);
  const origin = baseUrl.origin;
  const cookie = process.env.SOURCE_COOKIE ?? '';
  const userAgent = process.env.SOURCE_USER_AGENT ?? DEFAULT_USER_AGENT;
  const playwrightFallback = parseBooleanFlag(process.env.PLAYWRIGHT_FALLBACK, true);
  const configuredProxies = parseProxyList();
  console.log(
    configuredProxies.length > 0
      ? `[Sitemap] Proxy(s) configuré(s) (${configuredProxies.length}) : ${configuredProxies.map(redactProxyUrl).join(', ')}`
      : '[Sitemap] Mode réseau direct (aucun SOURCE_PROXY_URL configuré).',
  );

  // 1. Vérifier l'accès à la page d'accueil et découvrir les sitemaps via /robots.txt
  const homeAttempt = await fetchHttpText(`${origin}/`, origin, cookie, userAgent);
  console.log(`[Sitemap] Accueil ${origin}/ -> ${homeAttempt.diagnostic}`);

  let robotsSitemaps: string[] = [];
  const robotsAttempt = await fetchHttpText(`${origin}/robots.txt`, origin, cookie, userAgent);
  if (robotsAttempt.ok) {
    robotsSitemaps = extractRobotsSitemaps(robotsAttempt.body, origin);
    if (robotsSitemaps.length > 0) {
      console.log(`[Sitemap] robots.txt indique ${robotsSitemaps.length} sitemap(s).`);
    }
  } else {
    console.log(`[Sitemap] robots.txt inaccessible (${robotsAttempt.diagnostic}).`);
  }

  const candidateUrls = buildCandidateSitemapUrls(baseUrl, robotsSitemaps, moviesOnly);
  const attemptDiagnostics: string[] = [];

  let rootParsed: ParsedSitemapResult | null = null;
  let rootSitemapUrl = '';
  let preferPlaywright = false;
  let pwPool: PlaywrightPool | null = null;
  let httpConsecutiveNetworkErrors =
    (homeAttempt.status === null ? 1 : 0) + (robotsAttempt.status === null ? 1 : 0);
  let httpTransportUnreachable = false;
  let playwrightTransportUnreachable = false;

  const ensurePool = () => {
    if (!pwPool) pwPool = new PlaywrightPool(Math.min(concurrency, 6));
    return pwPool;
  };

  try {
    // 2. Essai HTTP direct sur toutes les URLs candidates
    for (const candidate of candidateUrls) {
      console.log(`[Sitemap] Tentative HTTP : ${candidate}`);
      const attempt = await tryFetchXmlHttp(candidate, origin, cookie, userAgent);
      if (attempt.ok) {
        httpConsecutiveNetworkErrors = 0;
        rootSitemapUrl = candidate;
        rootParsed = attempt.parsedText
          ? await parseSitemapString(attempt.parsedText)
          : await parseSitemapStream(attempt.stream!);
        break;
      }
      console.warn(`[Sitemap] Échec HTTP sur ${candidate} -> ${attempt.diagnostic}`);
      attemptDiagnostics.push(`${candidate} => ${attempt.diagnostic}`);

      if (attempt.status === null) {
        httpConsecutiveNetworkErrors += 1;
        if (httpConsecutiveNetworkErrors >= 4) {
          httpTransportUnreachable = true;
          console.warn(
            '[Sitemap] Plusieurs erreurs réseau pures consécutives en HTTP — arrêt anticipé de la boucle HTTP.',
          );
          break;
        }
      } else {
        httpConsecutiveNetworkErrors = 0;
      }
    }

    // 3. Fallback Playwright Chromium si HTTP bloqué (403 Cloudflare, TLS fingerprint, challenge)
    let activeCookie = cookie;
    if (!rootParsed && playwrightFallback) {
      console.log('[Sitemap] Bascule sur Playwright Chromium pour tenter la lecture du sitemap...');
      const pool = ensurePool();
      let pwConsecutiveTransportErrors = 0;
      let pwConsecutiveCloudflareBlocks = 0;
      for (const candidate of candidateUrls) {
        console.log(`[Sitemap] Tentative Playwright : ${candidate}`);
        const pwAttempt = await tryFetchXmlPlaywright(pool, candidate, activeCookie, userAgent);
        if (pwAttempt.updatedCookie) {
          activeCookie = pwAttempt.updatedCookie;
        }
        if (pwAttempt.ok) {
          pwConsecutiveTransportErrors = 0;
          pwConsecutiveCloudflareBlocks = 0;
          rootSitemapUrl = candidate;
          rootParsed = await parseSitemapString(pwAttempt.xmlText);
          preferPlaywright = true;
          break;
        }
        console.warn(`[Sitemap] Échec Playwright sur ${candidate} -> ${pwAttempt.diagnostic}`);
        attemptDiagnostics.push(`[PW] ${candidate} => ${pwAttempt.diagnostic}`);

        if (isPlaywrightTransportError(pwAttempt.diagnostic)) {
          pwConsecutiveTransportErrors += 1;
          if (pwConsecutiveTransportErrors >= 2) {
            playwrightTransportUnreachable = true;
            console.warn(
              '[Sitemap] Erreur transport/tunnel persistante sous Playwright — arrêt anticipé des tentatives Playwright.',
            );
            break;
          }
        } else {
          pwConsecutiveTransportErrors = 0;
          if (
            pwAttempt.diagnostic.includes('Playwright HTTP 403') &&
            detectCloudflareChallenge(pwAttempt.diagnostic, 403)
          ) {
            pwConsecutiveCloudflareBlocks += 1;
            if (pwConsecutiveCloudflareBlocks >= 3) {
              console.warn(
                '[Sitemap] Blocage Cloudflare 403 persistant sous Playwright — arrêt anticipé de la boucle sitemap.',
              );
              break;
            }
          } else {
            pwConsecutiveCloudflareBlocks = 0;
          }
        }
      }
    }

    // 4. Fallback Découverte HTML / WP REST si les sitemaps XML sont bloqués (ex. 403 nginx) mais le site répond
    if (!rootParsed) {
      const discovered = new Map<string, string | null>();
      if (!httpTransportUnreachable) {
        const wpEndpoints = moviesOnly
          ? [
              '/wp-json/wp/v2/posts?per_page=100&page=1',
              '/wp-json/wp/v2/movies?per_page=100&page=1',
            ]
          : [
              '/wp-json/wp/v2/posts?per_page=100&page=1',
              '/wp-json/wp/v2/movies?per_page=100&page=1',
              '/wp-json/wp/v2/series?per_page=100&page=1',
              '/wp-json/wp/v2/animes?per_page=100&page=1',
            ];

        await runPool(wpEndpoints, Math.min(concurrency, wpEndpoints.length), async (ep) => {
          const res = await fetchHttpText(`${origin}${ep}`, origin, activeCookie, userAgent);
          if (res.ok) {
            try {
              const items = extractWpRestUrls(JSON.parse(res.body));
              for (const it of items) {
                if (!isEditorialOrIgnoredUrl(it.loc, moviesOnly)) {
                  discovered.set(it.loc, it.lastmod);
                }
              }
            } catch {
              // ignore non-json
            }
          }
        });
      }

      let effectiveHomeBody = homeAttempt.ok ? homeAttempt.body : '';
      let preferPlaywrightHtml = false;
      if (!effectiveHomeBody && playwrightFallback && !playwrightTransportUnreachable) {
        const pwHome = await tryFetchHtmlPlaywright(ensurePool(), `${origin}/`, activeCookie, userAgent);
        if (pwHome.updatedCookie) {
          activeCookie = pwHome.updatedCookie;
        }
        console.log(`[Sitemap] Accueil Playwright ${origin}/ -> ${pwHome.diagnostic}`);
        if (pwHome.ok) {
          effectiveHomeBody = pwHome.body;
          preferPlaywrightHtml = true;
        }
      }

      if (effectiveHomeBody) {
        const maxPages = Math.min(
          Math.max(Number.parseInt(process.env.DISCOVERY_MAX_PAGES ?? '60', 10) || 60, 1),
          200,
        );
        const seedArchives = moviesOnly
          ? [
              `${origin}/film-en-streaming/`,
              `${origin}/films/`,
              `${origin}/film/`,
              `${origin}/films-streaming/`,
              `${origin}/film-streaming/`,
              `${origin}/films-en-streaming/`,
              `${origin}/film-ancien/`,
              `${origin}/films-prochainement/`,
              `${origin}/sagas/`,
              `${origin}/collections/`,
            ]
          : [
              `${origin}/`,
              `${origin}/film-en-streaming/`,
              `${origin}/films/`,
              `${origin}/sagas/`,
              `${origin}/serie-en-streaming/`,
              `${origin}/series/`,
              `${origin}/animes/`,
            ];
        const visitedPages = new Set<string>();
        const pageQueue: string[] = [...seedArchives];
        let activeHtmlWorkers = 0;

        const runHtmlQueue = async () => {
          const htmlWorker = async () => {
            while (visitedPages.size < maxPages) {
              const pageUrl = pageQueue.shift();
              if (!pageUrl) {
                if (activeHtmlWorkers === 0) break;
                await new Promise((r) => setTimeout(r, 25));
                continue;
              }
              if (visitedPages.has(pageUrl)) continue;
              visitedPages.add(pageUrl);
              activeHtmlWorkers += 1;

              try {
                let htmlBody = '';
                if (pageUrl === `${origin}/` && effectiveHomeBody) {
                  htmlBody = effectiveHomeBody;
                } else if (!preferPlaywrightHtml) {
                  const res = await fetchHttpText(pageUrl, origin, activeCookie, userAgent);
                  if (res.ok) {
                    htmlBody = res.body;
                  } else if (
                    (res.status === 403 || res.status === 503) &&
                    playwrightFallback &&
                    !playwrightTransportUnreachable
                  ) {
                    const pwRes = await tryFetchHtmlPlaywright(
                      ensurePool(),
                      pageUrl,
                      activeCookie,
                      userAgent,
                    );
                    if (pwRes.updatedCookie) activeCookie = pwRes.updatedCookie;
                    if (pwRes.ok) {
                      htmlBody = pwRes.body;
                      preferPlaywrightHtml = true;
                    }
                  }
                } else if (playwrightFallback && !playwrightTransportUnreachable) {
                  const pwRes = await tryFetchHtmlPlaywright(
                    ensurePool(),
                    pageUrl,
                    activeCookie,
                    userAgent,
                  );
                  if (pwRes.updatedCookie) activeCookie = pwRes.updatedCookie;
                  if (pwRes.ok) htmlBody = pwRes.body;
                }
                if (!htmlBody) continue;

                const { mediaUrls, nextPageUrls } = extractMediaLinksFromHtml(
                  htmlBody,
                  pageUrl,
                  origin,
                  { moviesOnly },
                );
                for (const mUrl of mediaUrls) {
                  if (!isEditorialOrIgnoredUrl(mUrl, moviesOnly) && !discovered.has(mUrl)) {
                    discovered.set(mUrl, null);
                  }
                }
                for (const nextUrl of nextPageUrls) {
                  if (!visitedPages.has(nextUrl) && visitedPages.size + pageQueue.length < maxPages * 2) {
                    pageQueue.push(nextUrl);
                  }
                }
              } finally {
                activeHtmlWorkers -= 1;
              }
            }
          };

          await Promise.all(
            Array.from({ length: Math.min(concurrency, maxPages) }, () => htmlWorker()),
          );
        };

        await runHtmlQueue();

        // Si aucune catégorie dédiée aux films n'a retourné d'URLs en mode moviesOnly, parcourir la page d'accueil
        if (moviesOnly && discovered.size === 0 && !visitedPages.has(`${origin}/`)) {
          pageQueue.push(`${origin}/`);
          await runHtmlQueue();
        }
      }

      if (discovered.size > 0) {
        const items = Array.from(discovered.entries()).map(([loc, lastmod]) => ({ loc, lastmod }));
        let totalInserted = 0;
        let totalUpdated = 0;
        let totalSkipped = 0;
        for (let i = 0; i < items.length; i += 500) {
          const stats = await upsertSitemapBatch(supabase, items.slice(i, i + 500));
          totalInserted += stats.inserted;
          totalUpdated += stats.updated;
          totalSkipped += stats.skippedUnchanged;
        }
        console.log(
          `[Sitemap] Découverte REST/HTML fallback terminée (sitemaps XML bloqués). URLs=${items.length}, nouvelles=${totalInserted}, mises_a_jour=${totalUpdated}, inchangees=${totalSkipped}`,
        );
        return;
      }

      const summary = attemptDiagnostics.slice(0, 6).join(' | ');
      const proxyHint =
        configuredProxies.length > 0
          ? `Proxy configuré (${configuredProxies.map(redactProxyUrl).join(', ')}) : vérifiez qu'il accepte le tunneling HTTPS CONNECT et qu'il n'est pas expiré ou bloqué.`
          : 'Aucun proxy configuré (SOURCE_PROXY_URL vide) : le runner GitHub est peut-être bloqué par Cloudflare/réseau.';
      const message =
        `Aucun sitemap valide ni contenu accessible sur ${origin} (Accueil: ${homeAttempt.diagnostic}). ` +
        `${proxyHint} ` +
        `Alternatives : utilisez un proxy résidentiel valide dans SOURCE_PROXY_URL, un runner auto-hébergé (RUNNER_LABEL=self-hosted), ou l'import local via sitemap_file. ` +
        `Détails : ${summary}`;
      await sendAlertWebhook('Échec découverte Sitemap', {
        Source: origin,
        Accueil: homeAttempt.diagnostic,
        Proxy: configuredProxies.length > 0 ? configuredProxies.map(redactProxyUrl).join(', ') : 'aucun',
        Diagnostics: summary,
      });
      throw new Error(message);
    }

    console.log(`[Sitemap] Sitemap racine détecté : ${rootSitemapUrl}`);

    const childSitemaps: string[] = [];
    const directItems: Array<{ loc: string; lastmod: string | null }> = [];

    if (rootParsed.kind === 'index') {
      for (const item of rootParsed.items) {
        if (shouldProcessSitemapUrl(item.loc, moviesOnly)) {
          childSitemaps.push(item.loc);
        } else {
          console.log(`[Sitemap] Ignoré (non-média ou exclu par MOVIES_ONLY) : ${item.loc}`);
        }
      }
    } else {
      for (const item of rootParsed.items) {
        if (!isEditorialOrIgnoredUrl(item.loc, moviesOnly)) {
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

    for (let i = 0; i < directItems.length; i += 500) {
      await flushBatch(directItems.slice(i, i + 500));
    }

    await runPool(childSitemaps, concurrency, async (childUrl) => {
      console.log(`[Sitemap] Streaming de : ${childUrl}`);

      let childParsedStreamed = false;
      if (!preferPlaywright) {
        const childAttempt = await tryFetchXmlHttp(childUrl, origin, activeCookie, userAgent);
        if (childAttempt.ok) {
          const buffer: Array<{ loc: string; lastmod: string | null }> = [];
          if (childAttempt.parsedText) {
            const parsed = await parseSitemapString(childAttempt.parsedText);
            for (const item of parsed.items) {
              if (parsed.kind === 'urlset' && !isEditorialOrIgnoredUrl(item.loc, moviesOnly)) {
                buffer.push(item);
                if (buffer.length >= 500) {
                  await flushBatch(buffer.splice(0, 500));
                }
              }
            }
          } else if (childAttempt.stream) {
            await parseSitemapStream(childAttempt.stream, async (item, kind) => {
              if (kind !== 'urlset' || isEditorialOrIgnoredUrl(item.loc, moviesOnly)) return;
              buffer.push(item);
              if (buffer.length >= 500) {
                await flushBatch(buffer.splice(0, 500));
              }
            });
          }
          if (buffer.length > 0) await flushBatch(buffer);
          childParsedStreamed = true;
        } else {
          console.warn(`[Sitemap] Échec HTTP enfant ${childUrl} (${childAttempt.diagnostic})`);
        }
      }

      if (!childParsedStreamed && playwrightFallback) {
        const pwChild = await tryFetchXmlPlaywright(ensurePool(), childUrl, activeCookie, userAgent);
        if (pwChild.ok) {
          const parsed = await parseSitemapString(pwChild.xmlText);
          const buffer: Array<{ loc: string; lastmod: string | null }> = [];
          for (const item of parsed.items) {
            if (parsed.kind === 'urlset' && !isEditorialOrIgnoredUrl(item.loc, moviesOnly)) {
              buffer.push(item);
              if (buffer.length >= 500) {
                await flushBatch(buffer.splice(0, 500));
              }
            }
          }
          if (buffer.length > 0) await flushBatch(buffer);
        } else {
          console.warn(`[Sitemap] Impossible de lire ${childUrl} via Playwright (${pwChild.diagnostic}), ignoré.`);
        }
      }
    });

    console.log(
      `[Sitemap] Terminé. URLs traitées=${totalDiscovered}, nouvelles=${totalInserted}, mises_a_jour=${totalUpdated}, inchangees=${totalSkipped}`,
    );
  } finally {
    if (pwPool) {
      await pwPool.close();
    }
  }
}

runSitemapDiscovery().catch((err) => {
  console.error('[Sitemap] Erreur fatale :', err instanceof Error ? err.message : err);
  process.exit(1);
});

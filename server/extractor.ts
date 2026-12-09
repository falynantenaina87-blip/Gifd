import type { Browser, BrowserContext, Page } from 'playwright';
import { mapPoolSettled } from './lib/concurrency';
import {
  detectCloudflareChallenge,
  parseHtmlPage,
} from './lib/metadata-parser';
import { proxiedFetch } from './lib/proxy-fetch';
import { validateExternalHttpUrl } from './lib/ssrf';
import { extractEmbedUrlsFromScriptOrHtml } from './lib/unpacker';
import {
  detectProvider,
  isAllowedPlayerUrl,
  isWrapperUrl,
  normalizeLangue,
  normalizeQualite,
} from './lib/url-filters';
import type {
  ApiCallTrace,
  ExtractionResult,
  LecteurDraft,
} from './types';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface ExtractOptions {
  cookie?: string;
  userAgent?: string;
  lastmod?: string | null;
  playwrightFallback?: boolean;
  playwrightPool?: PlaywrightPool;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowPrivateInTests?: boolean;
}

interface ResolvedPlayItem {
  name: string;
  langue: string;
  qualite: string;
  url: string | null;
  key: string | null;
  index: string | null;
}

export function parseProxyConfig(
  rawProxy = process.env.SOURCE_PROXY_URL ?? process.env.HTTPS_PROXY ?? '',
): { server: string; username?: string; password?: string } | undefined {
  const trimmed = rawProxy.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const config: { server: string; username?: string; password?: string } = {
      server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`,
    };
    if (parsed.username) config.username = decodeURIComponent(parsed.username);
    if (parsed.password) config.password = decodeURIComponent(parsed.password);
    return config;
  } catch {
    return { server: trimmed };
  }
}

export class PlaywrightPool {
  private browser: Browser | null = null;
  private maxConcurrency: number;
  private activeCount = 0;
  private waitQueue: Array<() => void> = [];

  constructor(maxConcurrency = 6) {
    this.maxConcurrency = Math.min(Math.max(maxConcurrency, 1), 6);
  }

  private async getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const { chromium } = await import('playwright');
      const proxy = parseProxyConfig();
      this.browser = await chromium.launch({
        headless: true,
        proxy,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
    }
    return this.browser;
  }

  async withPage<T>(
    targetUrl: string,
    cookieHeader: string,
    userAgent: string,
    fn: (page: Page, context: BrowserContext) => Promise<T>,
  ): Promise<T> {
    if (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.waitQueue.push(resolve));
    }
    this.activeCount += 1;

    let context: BrowserContext | null = null;
    try {
      const browser = await this.getBrowser();
      context = await browser.newContext({
        userAgent,
        locale: 'fr-FR',
        viewport: { width: 1280, height: 800 },
      });

      const parsedUrl = new URL(targetUrl);
      if (cookieHeader.trim()) {
        const cookies = parseCookieHeader(cookieHeader, parsedUrl.hostname, parsedUrl.origin);
        if (cookies.length > 0) {
          try {
            await context.addCookies(cookies);
          } catch {
            // Fallback unitaire si un cookie individuel reste rejeté par CDP
            for (const singleCookie of cookies) {
              try {
                await context.addCookies([singleCookie]);
              } catch {
                console.warn(`[Playwright] Cookie ignoré (format invalide) : ${singleCookie.name}`);
              }
            }
          }
        }
      }

      const page = await context.newPage();

      await page.route('**/*', (route) => {
        const req = route.request();
        const resourceType = req.resourceType();
        const reqUrl = req.url().toLowerCase();

        if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)) {
          return route.abort();
        }
        if (
          reqUrl.includes('googletagmanager.com') ||
          reqUrl.includes('google-analytics.com') ||
          reqUrl.includes('doubleclick.net') ||
          reqUrl.includes('googlesyndication.com') ||
          reqUrl.includes('facebook.net') ||
          reqUrl.includes('popads') ||
          reqUrl.includes('exoclick') ||
          reqUrl.includes('gid.js')
        ) {
          return route.abort();
        }
        return route.continue();
      });

      return await fn(page, context);
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      this.activeCount -= 1;
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}

const COOKIE_ATTRIBUTE_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'samesite',
  'priority',
  'partitioned',
  'httponly',
  'secure',
]);

// RFC 6265 cookie-name token: ASCII visibles sauf séparateurs ()<>@,;:\"/[]?={} et espaces
const VALID_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Valeur ASCII imprimable sans contrôle ni ; ni \r\n
const VALID_COOKIE_VALUE_RE = /^[\x21-\x3a\x3c-\x7e]*$/;

export interface ParsedPlaywrightCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
}

export function parseCookieHeader(
  cookieHeader: string,
  domain: string,
  originUrl?: string,
): ParsedPlaywrightCookie[] {
  let raw = cookieHeader.replace(/[\r\n]+/g, ' ').trim();
  if (!raw) return [];

  // Retirer guillemets englobants éventuels (copie .env / secrets)
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }

  // Support d'un export JSON (ex: extension Cookie-Editor)
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const fromJson: ParsedPlaywrightCookie[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          const value = typeof rec.value === 'string' ? rec.value.trim() : '';
          if (!VALID_COOKIE_NAME_RE.test(name) || !VALID_COOKIE_VALUE_RE.test(value)) continue;
          if (originUrl) {
            fromJson.push({
              name,
              value,
              url: `${originUrl.replace(/\/+$/, '')}/`,
              secure: originUrl.startsWith('https://') ? true : undefined,
            });
          } else {
            fromJson.push({ name, value, domain, path: '/' });
          }
        }
        if (fromJson.length > 0) return fromJson;
      }
    } catch {
      // Fall through to standard header parsing
    }
  }

  // Retirer préfixe "Cookie:" ou "cookie:" si collé depuis DevTools / curl
  raw = raw.replace(/^cookie\s*:\s*/i, '');

  const seen = new Map<string, ParsedPlaywrightCookie>();

  for (const part of raw.split(';')) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;

    const eqIdx = trimmedPart.indexOf('=');
    if (eqIdx <= 0) continue;

    const name = trimmedPart.slice(0, eqIdx).trim();
    let value = trimmedPart.slice(eqIdx + 1).trim();

    if (COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) continue;
    if (!VALID_COOKIE_NAME_RE.test(name)) continue;

    // Retirer guillemets autour de la valeur si présents et vérifier caractères autorisés
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (!VALID_COOKIE_VALUE_RE.test(value)) continue;

    if (originUrl) {
      const isHttps = originUrl.startsWith('https://');
      if (!isHttps && (/^__Host-/i.test(name) || /^__Secure-/i.test(name))) {
        continue;
      }
      seen.set(name, {
        name,
        value,
        url: `${originUrl.replace(/\/+$/, '')}/`,
        secure: isHttps ? true : undefined,
      });
    } else {
      seen.set(name, {
        name,
        value,
        domain: domain.replace(/^\.+/, ''),
        path: '/',
      });
    }
  }

  return Array.from(seen.values());
}

export function sanitizeCookieHeader(rawCookie: string): string {
  const cookies = parseCookieHeader(rawCookie, 'localhost');
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

function buildHeaders(
  url: string,
  cookie: string,
  userAgent: string,
  referer?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': userAgent || DEFAULT_USER_AGENT,
    'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    Referer: referer ?? `${new URL(url).origin}/`,
  };
  const cleanCookie = sanitizeCookieHeader(cookie);
  if (cleanCookie) {
    headers.Cookie = cleanCookie;
  }
  return headers;
}

function normalizeCoflixResolvePayload(payload: unknown): {
  defaultKey: string | null;
  items: ResolvedPlayItem[];
} {
  const items: ResolvedPlayItem[] = [];
  let defaultKey: string | null = null;

  if (!payload || typeof payload !== 'object') {
    return { defaultKey, items };
  }

  const obj = payload as Record<string, unknown>;
  if (typeof obj.k === 'string') defaultKey = obj.k;
  if (typeof obj.key === 'string') defaultKey = obj.key;

  const pushEntry = (raw: unknown, fallbackLang = '', idxFallback = 0) => {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    const name = String(item.name ?? item.server ?? item.label ?? item.title ?? `Serveur ${idxFallback + 1}`);
    const langue = String(item.lang ?? item.language ?? item.langue ?? fallbackLang ?? '');
    const qualite = String(item.quality ?? item.qualite ?? '');
    const direct =
      (typeof item.url === 'string' && item.url) ||
      (typeof item.embed === 'string' && item.embed) ||
      (typeof item.iframe === 'string' && item.iframe) ||
      (typeof item.src === 'string' && item.src) ||
      (typeof item.hls === 'string' && item.hls) ||
      null;

    const k = typeof item.k === 'string' ? item.k : typeof item.key === 'string' ? item.key : defaultKey;
    const i =
      item.i !== undefined && item.i !== null
        ? String(item.i)
        : item.index !== undefined && item.index !== null
          ? String(item.index)
          : String(idxFallback);

    items.push({
      name,
      langue,
      qualite,
      url: direct,
      key: k,
      index: i,
    });
  };

  if (Array.isArray(payload)) {
    payload.forEach((entry, idx) => pushEntry(entry, '', idx));
    return { defaultKey, items };
  }

  const arrayKeys = ['servers', 'items', 'players', 'sources', 'data', 'links'];
  for (const key of arrayKeys) {
    if (Array.isArray(obj[key])) {
      (obj[key] as unknown[]).forEach((entry, idx) => pushEntry(entry, '', idx));
    }
  }

  // Groupé par langue (ex: { vf: [...], vostfr: [...], vff: [...] })
  for (const langKey of ['vf', 'vostfr', 'vff', 'vo', 'VF', 'VOSTFR', 'VFF', 'VO']) {
    if (Array.isArray(obj[langKey])) {
      (obj[langKey] as unknown[]).forEach((entry, idx) => pushEntry(entry, langKey, idx));
    }
  }

  return { defaultKey, items };
}

async function resolveWrapperChain(
  initialUrl: string,
  sourceOrigin: string,
  options: {
    cookie: string;
    userAgent: string;
    fetchImpl: typeof fetch;
    timeoutMs: number;
    allowPrivateInTests: boolean;
    apiCalls: ApiCallTrace[];
  },
): Promise<{ finalUrl: string | null; hops: string[] }> {
  const hops: string[] = [initialUrl];
  let currentUrl = initialUrl;

  for (let depth = 0; depth < 3; depth += 1) {
    if (!options.allowPrivateInTests) {
      validateExternalHttpUrl(currentUrl);
    }

    if (!isWrapperUrl(currentUrl, sourceOrigin)) {
      return { finalUrl: isAllowedPlayerUrl(currentUrl) ? currentUrl : null, hops };
    }

    const started = Date.now();
    let res: Response;
    try {
      res = await options.fetchImpl(currentUrl, {
        headers: buildHeaders(currentUrl, options.cookie, options.userAgent, `${sourceOrigin}/`),
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(options.timeoutMs, 8000)),
      });
    } catch {
      return { finalUrl: null, hops };
    }

    options.apiCalls.push({
      method: 'GET',
      url: currentUrl,
      status: res.status,
      durationMs: Date.now() - started,
      note: `wrapper-hop-${depth + 1}`,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return { finalUrl: null, hops };
      const nextUrl = new URL(location, currentUrl).toString();
      hops.push(nextUrl);
      currentUrl = nextUrl;
      if (!isWrapperUrl(currentUrl, sourceOrigin)) {
        return { finalUrl: isAllowedPlayerUrl(currentUrl) ? currentUrl : null, hops };
      }
      continue;
    }

    if (!res.ok) {
      return { finalUrl: null, hops };
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const bodyText = await res.text();

    if (contentType.includes('application/json')) {
      try {
        const json = JSON.parse(bodyText) as Record<string, unknown>;
        const jsonUrl =
          (typeof json.url === 'string' && json.url) ||
          (typeof json.embed === 'string' && json.embed) ||
          (typeof json.iframe === 'string' && json.iframe) ||
          (typeof json.src === 'string' && json.src) ||
          (typeof json.hls === 'string' && json.hls) ||
          null;
        if (jsonUrl) {
          const abs = new URL(jsonUrl, currentUrl).toString();
          hops.push(abs);
          if (!isWrapperUrl(abs, sourceOrigin)) {
            return { finalUrl: isAllowedPlayerUrl(abs) ? abs : null, hops };
          }
          currentUrl = abs;
          continue;
        }
      } catch {
        // ignore invalid json
      }
    }

    // HTML / JS wrapper (iframe, atob, window.location, eval(p,a,c,k,e,d))
    const extracted = extractEmbedUrlsFromScriptOrHtml(bodyText, currentUrl).filter((u) =>
      isAllowedPlayerUrl(u),
    );
    const nonWrapper = extracted.find((u) => !isWrapperUrl(u, sourceOrigin));
    if (nonWrapper) {
      hops.push(nonWrapper);
      return { finalUrl: nonWrapper, hops };
    }
    const nextWrapper = extracted.find((u) => u !== currentUrl && !hops.includes(u));
    if (nextWrapper) {
      hops.push(nextWrapper);
      currentUrl = nextWrapper;
      continue;
    }

    break;
  }

  return {
    finalUrl:
      !isWrapperUrl(currentUrl, sourceOrigin) && isAllowedPlayerUrl(currentUrl) ? currentUrl : null,
    hops,
  };
}

export async function extractMediaPage(
  targetUrl: string,
  options: ExtractOptions = {},
): Promise<ExtractionResult> {
  const startedAt = Date.now();
  const cookie = options.cookie ?? process.env.SOURCE_COOKIE ?? '';
  const userAgent = options.userAgent ?? process.env.SOURCE_USER_AGENT ?? DEFAULT_USER_AGENT;
  const fetchImpl = options.fetchImpl ?? proxiedFetch;
  const timeoutMs = options.timeoutMs ?? 15000;
  const allowPrivateInTests = options.allowPrivateInTests ?? false;
  const playwrightFallback = options.playwrightFallback ?? true;

  const apiCalls: ApiCallTrace[] = [];
  const warnings: string[] = [];

  const parsedUrl = allowPrivateInTests ? new URL(targetUrl) : validateExternalHttpUrl(targetUrl);
  const sourceOrigin = parsedUrl.origin;

  // --- NIVEAU A : HTTP + API REST directe ---
  const pageStart = Date.now();
  let pageRes: Response;
  try {
    pageRes = await fetchImpl(parsedUrl.toString(), {
      headers: buildHeaders(parsedUrl.toString(), cookie, userAgent),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      url: targetUrl,
      pageKind: 'error',
      levelUsed: 'none',
      httpStatus: null,
      blockedReason: null,
      film: null,
      lecteurs: [],
      discoveredEpisodes: [],
      discoveredMovies: [],
      hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
      apiCalls,
      warnings: [`Erreur réseau HTTP : ${err instanceof Error ? err.message : String(err)}`],
      durationMs: Date.now() - startedAt,
    };
  }

  apiCalls.push({
    method: 'PAGE',
    url: parsedUrl.toString(),
    status: pageRes.status,
    durationMs: Date.now() - pageStart,
  });

  if (pageRes.status === 404 || pageRes.status === 410) {
    return {
      url: targetUrl,
      pageKind: 'error',
      levelUsed: 'A',
      httpStatus: pageRes.status,
      blockedReason: 'not_found',
      film: null,
      lecteurs: [],
      discoveredEpisodes: [],
      discoveredMovies: [],
      hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
      apiCalls,
      warnings: [`Page introuvable (HTTP ${pageRes.status})`],
      durationMs: Date.now() - startedAt,
    };
  }

  const html = await pageRes.text();
  const isCloudflare = detectCloudflareChallenge(html, pageRes.status);

  if (pageRes.status === 429) {
    return {
      url: targetUrl,
      pageKind: 'error',
      levelUsed: 'A',
      httpStatus: 429,
      blockedReason: 'rate_limit',
      film: null,
      lecteurs: [],
      discoveredEpisodes: [],
      discoveredMovies: [],
      hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
      apiCalls,
      warnings: ['Rate limit HTTP 429 détecté'],
      durationMs: Date.now() - startedAt,
    };
  }

  if (pageRes.status === 403 && !isCloudflare) {
    return {
      url: targetUrl,
      pageKind: 'error',
      levelUsed: 'A',
      httpStatus: 403,
      blockedReason: 'forbidden',
      film: null,
      lecteurs: [],
      discoveredEpisodes: [],
      discoveredMovies: [],
      hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
      apiCalls,
      warnings: ['Accès refusé HTTP 403 (blocage proxy/cookie, sans challenge Cloudflare)'],
      durationMs: Date.now() - startedAt,
    };
  }

  if (isCloudflare && !playwrightFallback) {
    return {
      url: targetUrl,
      pageKind: 'error',
      levelUsed: 'A',
      httpStatus: pageRes.status,
      blockedReason: 'cloudflare',
      film: null,
      lecteurs: [],
      discoveredEpisodes: [],
      discoveredMovies: [],
      hints: { tmdb_id: null, pid: null, tid: null, type: null, nonce: null, playerButtonsCount: 0 },
      apiCalls,
      warnings: ['Challenge Cloudflare détecté'],
      durationMs: Date.now() - startedAt,
    };
  }

  const parsed = parseHtmlPage(html, parsedUrl.toString(), options.lastmod ?? null);

  if (parsed.pageKind === 'serie_index' || parsed.pageKind === 'saga_index') {
    return {
      url: targetUrl,
      pageKind: parsed.pageKind,
      levelUsed: 'A',
      httpStatus: pageRes.status,
      blockedReason: null,
      film: parsed.film,
      lecteurs: [],
      discoveredEpisodes: parsed.discoveredEpisodes,
      discoveredMovies: parsed.discoveredMovies,
      hints: parsed.hints,
      apiCalls,
      warnings,
      durationMs: Date.now() - startedAt,
    };
  }

  const lecteursMap = new Map<string, LecteurDraft>();
  const addLecteur = (draft: LecteurDraft) => {
    if (!isAllowedPlayerUrl(draft.url_iframe, draft.nom_serveur)) return;
    if (!lecteursMap.has(draft.url_iframe)) {
      lecteursMap.set(draft.url_iframe, draft);
    }
  };

  for (const l of parsed.directLecteurs) {
    addLecteur(l);
  }

  // Résolution parallèle des wrappers trouvés directement dans le HTML (max 6 concurrents, timeout 8s/saut)
  const wrapperTimeoutMs = Math.min(timeoutMs, 8000);
  const playTimeoutMs = Math.min(timeoutMs, 10000);
  let resolveReturnedEmptyList = false;

  await mapPoolSettled(parsed.wrapperUrls, 6, async (w) => {
    const resolved = await resolveWrapperChain(w.url, sourceOrigin, {
      cookie,
      userAgent,
      fetchImpl,
      timeoutMs: wrapperTimeoutMs,
      allowPrivateInTests,
      apiCalls,
    });
    if (resolved.finalUrl) {
      addLecteur({
        nom_serveur: w.label || detectProvider(resolved.finalUrl),
        fournisseur: detectProvider(resolved.finalUrl, w.label),
        langue: normalizeLangue(w.langueRaw || w.label),
        qualite: normalizeQualite(w.qualiteRaw || w.label),
        url_iframe: resolved.finalUrl,
        statut: 'actif',
        source_step: 'wrapper-resolve',
        resolution_hops: resolved.hops,
      });
    }
  });

  // Appel API REST /wp-json/coflix/v1/resolve si indices présents
  if (parsed.hints.tmdb_id || parsed.hints.pid || parsed.hints.tid) {
    const resolveParams = new URLSearchParams();
    if (parsed.hints.tmdb_id) resolveParams.set('tmdb', parsed.hints.tmdb_id);
    if (parsed.hints.type === 'tv' || parsed.pageKind === 'episode') {
      resolveParams.set('type', 'tv');
      resolveParams.set('season', String(Math.max(parsed.film.saison, 1)));
      resolveParams.set('episode', String(Math.max(parsed.film.episode, 1)));
      if (parsed.hints.tid) resolveParams.set('tid', parsed.hints.tid);
      if (parsed.hints.pid) resolveParams.set('pid', parsed.hints.pid);
    } else {
      resolveParams.set('type', 'movie');
      if (parsed.film.annee) resolveParams.set('year', String(parsed.film.annee));
      if (parsed.hints.pid) resolveParams.set('pid', parsed.hints.pid);
    }

    const resolveUrl = `${sourceOrigin}/wp-json/coflix/v1/resolve?${resolveParams.toString()}`;
    const resolveStarted = Date.now();
    try {
      const resolveRes = await fetchImpl(resolveUrl, {
        headers: buildHeaders(resolveUrl, cookie, userAgent, parsedUrl.toString()),
        signal: AbortSignal.timeout(playTimeoutMs),
      });
      apiCalls.push({
        method: 'GET',
        url: resolveUrl,
        status: resolveRes.status,
        durationMs: Date.now() - resolveStarted,
      });

      if (resolveRes.ok) {
        const resolveJson = await resolveRes.json().catch(() => null);
        const { items } = normalizeCoflixResolvePayload(resolveJson);
        if (resolveJson !== null && items.length === 0) {
          resolveReturnedEmptyList = true;
        }

        // Résolution parallèle de tous les serveurs /play + wrappers (concurrence 6)
        await mapPoolSettled(items, 6, async (item) => {
          let candidateUrl = item.url;
          const hops: string[] = [];

          if (!candidateUrl && item.key && item.index !== null) {
            const playUrl = `${sourceOrigin}/wp-json/coflix/v1/play?k=${encodeURIComponent(item.key)}&i=${encodeURIComponent(item.index)}`;
            const playStarted = Date.now();
            try {
              const playRes = await fetchImpl(playUrl, {
                headers: buildHeaders(playUrl, cookie, userAgent, parsedUrl.toString()),
                redirect: 'manual',
                signal: AbortSignal.timeout(playTimeoutMs),
              });
              apiCalls.push({
                method: 'GET',
                url: playUrl,
                status: playRes.status,
                durationMs: Date.now() - playStarted,
              });
              hops.push(playUrl);

              if (playRes.status >= 300 && playRes.status < 400) {
                const loc = playRes.headers.get('location');
                if (loc) candidateUrl = new URL(loc, playUrl).toString();
              } else if (playRes.ok) {
                const ct = (playRes.headers.get('content-type') ?? '').toLowerCase();
                const text = await playRes.text();
                if (ct.includes('application/json')) {
                  const j = JSON.parse(text) as Record<string, unknown>;
                  const raw =
                    (typeof j.url === 'string' && j.url) ||
                    (typeof j.embed === 'string' && j.embed) ||
                    (typeof j.iframe === 'string' && j.iframe) ||
                    (typeof j.src === 'string' && j.src) ||
                    (typeof j.hls === 'string' && j.hls) ||
                    null;
                  if (raw) candidateUrl = new URL(raw, playUrl).toString();
                } else {
                  const found = extractEmbedUrlsFromScriptOrHtml(text, playUrl);
                  if (found[0]) candidateUrl = found[0];
                }
              }
            } catch (err) {
              warnings.push(`Erreur /play (${item.name}): ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          if (candidateUrl) {
            const absCandidate = new URL(candidateUrl, sourceOrigin).toString();
            let finalUrl: string | null = absCandidate;
            let allHops = [...hops, absCandidate];

            if (isWrapperUrl(absCandidate, sourceOrigin)) {
              const unwrapped = await resolveWrapperChain(absCandidate, sourceOrigin, {
                cookie,
                userAgent,
                fetchImpl,
                timeoutMs: wrapperTimeoutMs,
                allowPrivateInTests,
                apiCalls,
              });
              finalUrl = unwrapped.finalUrl;
              allHops = [...hops, ...unwrapped.hops];
            }

            if (finalUrl && isAllowedPlayerUrl(finalUrl, item.name)) {
              addLecteur({
                nom_serveur: item.name,
                fournisseur: detectProvider(finalUrl, item.name),
                langue: normalizeLangue(item.langue || item.name),
                qualite: normalizeQualite(item.qualite || item.name),
                url_iframe: finalUrl,
                statut: 'actif',
                source_step: 'coflix-api',
                resolution_hops: allHops,
              });
            }
          }
        });
      }
    } catch (err) {
      warnings.push(`Appel /wp-json/coflix/v1/resolve échoué : ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Boutons AJAX WordPress / Coflix play directs en parallèle (concurrence 6)
  await mapPoolSettled(parsed.playerButtons, 6, async (btn) => {
    if (btn.key && btn.index !== null) {
      const playUrl = `${sourceOrigin}/wp-json/coflix/v1/play?k=${encodeURIComponent(btn.key)}&i=${encodeURIComponent(btn.index)}`;
      const resolved = await resolveWrapperChain(playUrl, sourceOrigin, {
        cookie,
        userAgent,
        fetchImpl,
        timeoutMs: wrapperTimeoutMs,
        allowPrivateInTests,
        apiCalls,
      });
      if (resolved.finalUrl) {
        addLecteur({
          nom_serveur: btn.serverName,
          fournisseur: detectProvider(resolved.finalUrl, btn.serverName),
          langue: normalizeLangue(btn.langueRaw),
          qualite: normalizeQualite(btn.qualiteRaw),
          url_iframe: resolved.finalUrl,
          statut: 'actif',
          source_step: 'button-play-key',
          resolution_hops: resolved.hops,
        });
      }
    } else if (btn.postId && btn.nume) {
      const ajaxUrl = `${sourceOrigin}/wp-admin/admin-ajax.php`;
      const ajaxStarted = Date.now();
      const form = new URLSearchParams({
        action: btn.action ?? 'doo_player_ajax',
        post: btn.postId,
        nume: btn.nume,
        type: btn.type ?? (parsed.hints.type === 'tv' ? 'tv' : 'movie'),
      });
      if (btn.nonce) form.set('nonce', btn.nonce);

      try {
        const ajaxRes = await fetchImpl(ajaxUrl, {
          method: 'POST',
          headers: {
            ...buildHeaders(ajaxUrl, cookie, userAgent, parsedUrl.toString()),
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(playTimeoutMs),
        });

        apiCalls.push({
          method: 'POST',
          url: ajaxUrl,
          status: ajaxRes.status,
          durationMs: Date.now() - ajaxStarted,
          note: `nume=${btn.nume}`,
        });

        if (ajaxRes.ok) {
          const text = await ajaxRes.text();
          let rawEmbed: string | null = null;
          try {
            const j = JSON.parse(text) as Record<string, unknown>;
            const maybe = j.embed_url ?? j.url ?? j.iframe ?? j.html;
            if (typeof maybe === 'string') {
              const found = extractEmbedUrlsFromScriptOrHtml(maybe, sourceOrigin);
              rawEmbed = found[0] ?? (maybe.startsWith('http') ? maybe : null);
            }
          } catch {
            const found = extractEmbedUrlsFromScriptOrHtml(text, sourceOrigin);
            rawEmbed = found[0] ?? null;
          }

          if (rawEmbed) {
            const finalResolved = isWrapperUrl(rawEmbed, sourceOrigin)
              ? await resolveWrapperChain(rawEmbed, sourceOrigin, {
                  cookie,
                  userAgent,
                  fetchImpl,
                  timeoutMs: wrapperTimeoutMs,
                  allowPrivateInTests,
                  apiCalls,
                })
              : { finalUrl: rawEmbed, hops: [rawEmbed] };

            if (finalResolved.finalUrl && isAllowedPlayerUrl(finalResolved.finalUrl, btn.serverName)) {
              addLecteur({
                nom_serveur: btn.serverName,
                fournisseur: detectProvider(finalResolved.finalUrl, btn.serverName),
                langue: normalizeLangue(btn.langueRaw),
                qualite: normalizeQualite(btn.qualiteRaw),
                url_iframe: finalResolved.finalUrl,
                statut: 'actif',
                source_step: 'admin-ajax',
                resolution_hops: finalResolved.hops,
              });
            }
          }
        }
      } catch (err) {
        warnings.push(`Erreur admin-ajax (${btn.serverName}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });

  let levelUsed: ExtractionResult['levelUsed'] = 'A';

  // --- NIVEAU B : Fallback Playwright intelligent (jamais sur 404/410, 403 non-CF, ou API resolve vide) ---
  if (
    playwrightFallback &&
    lecteursMap.size === 0 &&
    !resolveReturnedEmptyList &&
    (parsed.pageKind === 'film' || parsed.pageKind === 'episode' || isCloudflare)
  ) {
    const ownedPool = options.playwrightPool ? null : new PlaywrightPool(1);
    const pool = options.playwrightPool ?? ownedPool!;
    const pwStart = Date.now();

    try {
      await pool.withPage(parsedUrl.toString(), cookie, userAgent, async (page) => {
        const interceptedUrls: Array<{ url: string; label: string }> = [];
        let signalSeq = 0;

        page.on('response', async (response) => {
          const rUrl = response.url();
          const lower = rUrl.toLowerCase();
          if (
            lower.includes('/wp-json/coflix/v1/resolve') ||
            lower.includes('/wp-json/coflix/v1/play') ||
            lower.includes('/wp-json/coflix/v1/hls') ||
            lower.includes('admin-ajax.php')
          ) {
            try {
              const text = await response.text();
              const json = JSON.parse(text) as unknown;
              const { items } = normalizeCoflixResolvePayload(json);
              for (const it of items) {
                if (it.url) {
                  interceptedUrls.push({ url: it.url, label: `${it.name} ${it.langue}` });
                  signalSeq += 1;
                }
              }
              const extracted = extractEmbedUrlsFromScriptOrHtml(text, sourceOrigin);
              for (const u of extracted) {
                interceptedUrls.push({ url: u, label: detectProvider(u) });
                signalSeq += 1;
              }
            } catch {
              // ignore non-json/redirect response bodies
            }
          } else if (/\.(m3u8|mp4)(\?|$)/i.test(lower)) {
            interceptedUrls.push({ url: rUrl, label: 'Direct Stream' });
            signalSeq += 1;
          }
        });

        await page.goto(parsedUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page
          .waitForSelector('iframe[src], .cfp-item, .cfp-menu-btn, .dooplay_player_option', {
            timeout: 800,
          })
          .catch(() => {});

        const getIframeSrcs = () =>
          page
            .evaluate(() =>
              Array.from(document.querySelectorAll('iframe'))
                .map((f) => f.getAttribute('src') || f.getAttribute('data-src') || '')
                .filter(Boolean),
            )
            .catch(() => [] as string[]);

        const waitReactiveSignal = async (prevSeq: number, prevIframeCount: number, maxMs = 400) => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            if (signalSeq > prevSeq) return;
            const currentIframes = await getIframeSrcs();
            if (currentIframes.length > prevIframeCount) return;
            await page.waitForTimeout(50);
          }
        };

        // Cliquer uniquement sur les boutons serveurs non encore résolus, avec attente réactive <= 400 ms
        const clickedLabels = new Set<string>();
        const selectorsToClick = ['.cfp-menu-btn', '.cfp-item', '.cfp-item.is-embed', '.dooplay_player_option'];
        for (const selector of selectorsToClick) {
          const count = await page.locator(selector).count();
          for (let idx = 0; idx < Math.min(count, 12); idx += 1) {
            const btn = page.locator(selector).nth(idx);
            const label = ((await btn.textContent().catch(() => '')) ?? '').trim();
            const normalizedLabel = label.toLowerCase();
            if (normalizedLabel && clickedLabels.has(normalizedLabel)) continue;
            if (normalizedLabel) clickedLabels.add(normalizedLabel);

            const prevSeq = signalSeq;
            const beforeIframes = await getIframeSrcs();
            await btn.click({ timeout: 2000 }).catch(() => {});
            await waitReactiveSignal(prevSeq, beforeIframes.length, 400);

            const iframeSrcs = await getIframeSrcs();
            for (const src of iframeSrcs) {
              interceptedUrls.push({ url: src, label });
            }
          }
        }

        // Collecter aussi les iframes initiales
        const domIframes = await page.evaluate(() =>
          Array.from(document.querySelectorAll('iframe'))
            .map((f) => ({
              url: f.getAttribute('src') || f.getAttribute('data-src') || '',
              label: f.getAttribute('title') || 'Iframe Playwright',
            }))
            .filter((x) => Boolean(x.url)),
        );
        interceptedUrls.push(...domIframes);

        await mapPoolSettled(interceptedUrls, 6, async (entry) => {
          try {
            const abs = new URL(entry.url, parsedUrl.toString()).toString();
            const finalResolved = isWrapperUrl(abs, sourceOrigin)
              ? await resolveWrapperChain(abs, sourceOrigin, {
                  cookie,
                  userAgent,
                  fetchImpl,
                  timeoutMs: wrapperTimeoutMs,
                  allowPrivateInTests,
                  apiCalls,
                })
              : { finalUrl: abs, hops: [abs] };

            if (finalResolved.finalUrl && isAllowedPlayerUrl(finalResolved.finalUrl, entry.label)) {
              addLecteur({
                nom_serveur: entry.label || detectProvider(finalResolved.finalUrl),
                fournisseur: detectProvider(finalResolved.finalUrl, entry.label),
                langue: normalizeLangue(entry.label),
                qualite: normalizeQualite(entry.label),
                url_iframe: finalResolved.finalUrl,
                statut: 'actif',
                source_step: 'playwright-fallback',
                resolution_hops: finalResolved.hops,
              });
            }
          } catch {
            // ignore invalid urls
          }
        });

        levelUsed = 'A+B';
        apiCalls.push({
          method: 'PLAYWRIGHT',
          url: parsedUrl.toString(),
          status: 200,
          durationMs: Date.now() - pwStart,
          note: `${lecteursMap.size} lecteur(s) capturé(s)`,
        });
      });
    } catch (err) {
      warnings.push(
        `Fallback Playwright indisponible ou échoué : ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (ownedPool) {
        await ownedPool.close();
      }
    }
  }

  return {
    url: targetUrl,
    pageKind: parsed.pageKind,
    levelUsed,
    httpStatus: pageRes.status,
    blockedReason: isCloudflare && lecteursMap.size === 0 ? 'cloudflare' : null,
    film: parsed.film,
    lecteurs: Array.from(lecteursMap.values()),
    discoveredEpisodes: parsed.discoveredEpisodes,
    discoveredMovies: parsed.discoveredMovies,
    hints: parsed.hints,
    apiCalls,
    warnings,
    durationMs: Date.now() - startedAt,
  };
}

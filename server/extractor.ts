import type { Browser, BrowserContext, Page } from 'playwright';
import { mapPoolSettled } from './lib/concurrency';
import {
  detectCloudflareChallenge,
  parseHtmlPage,
} from './lib/metadata-parser';
import {
  formatFetchError,
  isProxyTransportError,
  parseProxyConfig,
  parseProxyList,
  proxiedFetch,
  proxyUrlToPlaywrightConfig,
  redactProxyUrl,
} from './lib/proxy-fetch';
export { parseProxyConfig };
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
  ExtractionDiagnostics,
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

function isChromiumProxyFailure(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('err_tunnel_connection_failed') ||
    msg.includes('err_proxy_connection_failed') ||
    msg.includes('err_socks_connection_failed') ||
    msg.includes('err_proxy_auth_unsupported') ||
    msg.includes('err_no_supported_proxies') ||
    msg.includes('err_proxy_certificate_invalid') ||
    isProxyTransportError(err)
  );
}

export class PlaywrightPool {
  private browsers = new Map<string, Browser>();
  private failedProxyKeys = new Set<string>();
  private loggedWarnings = new Set<string>();
  private maxConcurrency: number;
  private activeCount = 0;
  private waitQueue: Array<() => void> = [];

  constructor(maxConcurrency = 6) {
    this.maxConcurrency = Math.min(Math.max(maxConcurrency, 1), 6);
  }

  private getCandidateModes(): Array<{ key: string; rawProxy: string | null }> {
    const proxies = parseProxyList();
    const modes: Array<{ key: string; rawProxy: string | null }> = [];
    const strict = /^(true|1|yes|oui)$/i.test((process.env.SOURCE_PROXY_STRICT ?? '').trim());

    for (const p of proxies) {
      if (this.failedProxyKeys.has(p)) continue;
      const cfg = proxyUrlToPlaywrightConfig(p);
      // Chromium ne supporte pas l'authentification username/password sur SOCKS5
      if (cfg && /^socks/i.test(cfg.server) && (cfg.username || cfg.password)) {
        const redacted = redactProxyUrl(p);
        if (!this.loggedWarnings.has(`socks-auth:${redacted}`)) {
          this.loggedWarnings.add(`socks-auth:${redacted}`);
          console.warn(
            `[Playwright] Proxy SOCKS authentifié (${redacted}) non supporté par Chromium — ignoré pour Playwright.`,
          );
        }
        this.failedProxyKeys.add(p);
        continue;
      }
      modes.push({ key: p, rawProxy: p });
    }

    if (!strict) {
      modes.push({ key: '__direct__', rawProxy: null });
    } else if (modes.length === 0) {
      // En mode strict, si tous les proxies ont été marqués, retenter le premier configuré
      if (proxies[0]) {
        modes.push({ key: proxies[0], rawProxy: proxies[0] });
      }
    }

    return modes;
  }

  private async getBrowser(modeKey: string, rawProxy: string | null): Promise<Browser> {
    let browser = this.browsers.get(modeKey);
    if (!browser || !browser.isConnected()) {
      const { chromium } = await import('playwright');
      const proxy = rawProxy ? proxyUrlToPlaywrightConfig(rawProxy) : undefined;
      browser = await chromium.launch({
        headless: true,
        proxy,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-blink-features=AutomationControlled',
        ],
      });
      this.browsers.set(modeKey, browser);
    }
    return browser;
  }

  private async runInBrowser<T>(
    modeKey: string,
    rawProxy: string | null,
    targetUrl: string,
    cookieHeader: string,
    userAgent: string,
    fn: (page: Page, context: BrowserContext) => Promise<T>,
    options?: { allowAssets?: boolean },
  ): Promise<T> {
    let context: BrowserContext | null = null;
    try {
      const browser = await this.getBrowser(modeKey, rawProxy);
      context = await browser.newContext({
        userAgent,
        locale: 'fr-FR',
        viewport: { width: 1280, height: 800 },
      });

      await context.addInitScript(() => {
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        } catch {
          // ignore
        }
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

        const isCloudflareAsset =
          reqUrl.includes('challenges.cloudflare.com') ||
          reqUrl.includes('/cdn-cgi/challenge-platform');

        if (resourceType === 'media') {
          return route.abort();
        }
        if (
          !options?.allowAssets &&
          !isCloudflareAsset &&
          ['image', 'stylesheet', 'font'].includes(resourceType)
        ) {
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
    }
  }

  async withPage<T>(
    targetUrl: string,
    cookieHeader: string,
    userAgent: string,
    fn: (page: Page, context: BrowserContext) => Promise<T>,
    options?: { allowAssets?: boolean },
  ): Promise<T> {
    if (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.waitQueue.push(resolve));
    }
    this.activeCount += 1;

    try {
      const modes = this.getCandidateModes();
      let lastError: unknown;

      for (let i = 0; i < modes.length; i += 1) {
        const mode = modes[i]!;
        try {
          return await this.runInBrowser(
            mode.key,
            mode.rawProxy,
            targetUrl,
            cookieHeader,
            userAgent,
            fn,
            options,
          );
        } catch (err) {
          lastError = err;
          const hasFallback = i < modes.length - 1;
          if (mode.rawProxy && hasFallback && isChromiumProxyFailure(err)) {
            this.failedProxyKeys.add(mode.key);
            const redacted = redactProxyUrl(mode.rawProxy);
            if (!this.loggedWarnings.has(`pw-fail:${redacted}`)) {
              this.loggedWarnings.add(`pw-fail:${redacted}`);
              console.warn(
                `[Playwright] Tunnel/proxy échoué via ${redacted} (${err instanceof Error ? err.message : String(err)}) — bascule sans proxy.`,
              );
            }
            const failedBrowser = this.browsers.get(mode.key);
            if (failedBrowser) {
              this.browsers.delete(mode.key);
              await failedBrowser.close().catch(() => {});
            }
            continue;
          }
          throw err;
        }
      }

      throw lastError ?? new Error('Aucun navigateur Playwright disponible.');
    } finally {
      this.activeCount -= 1;
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }

  async close(): Promise<void> {
    const closing = Array.from(this.browsers.values()).map((b) => b.close().catch(() => {}));
    this.browsers.clear();
    await Promise.all(closing);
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

const RESOLVE_CONTAINER_KEYS = [
  'servers',
  'items',
  'players',
  'sources',
  'data',
  'links',
  'embeds',
  'results',
  'result',
  'options',
  'streams',
  'providers',
  'mirrors',
];

const RESOLVE_LANG_KEYS = new Set([
  'vf',
  'vostfr',
  'vff',
  'vo',
  'vfq',
  'multi',
  'french',
  'truefrench',
  'english',
  'sub',
]);

const NON_PLAYER_META_KEYS = new Set([
  'meta',
  'affiche',
  'affiche2',
  'poster',
  'backdrop',
  'cover',
  'image',
  'img',
  'thumb',
  'trailer',
  'tagz',
  'bkp',
  'synopsis',
]);

function isStrictlyEmptyResolveValue(value: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) {
    return value.length === 0 || value.every((entry) => isStrictlyEmptyResolveValue(entry, depth + 1));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return true;
    for (const [k, v] of entries) {
      const lowerKey = k.toLowerCase();
      if (['ok', 'success', 'status'].includes(lowerKey) && (v === true || v === false || v === 'empty' || v === 200)) {
        continue;
      }
      if (['total', 'count'].includes(lowerKey) && v === 0) {
        continue;
      }
      if (!isStrictlyEmptyResolveValue(v, depth + 1)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function normalizeCoflixResolvePayload(payload: unknown): {
  defaultKey: string | null;
  items: ResolvedPlayItem[];
  isCanonicalEmpty: boolean;
} {
  const items: ResolvedPlayItem[] = [];
  let defaultKey: string | null = null;

  if (!payload || typeof payload !== 'object') {
    return {
      defaultKey,
      items,
      isCanonicalEmpty: isStrictlyEmptyResolveValue(payload),
    };
  }

  const pushEntry = (raw: unknown, fallbackLang = '', idxFallback = 0, inheritedKey: string | null = null, keyHintName = '') => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^https?:\/\/|^\/[^/]/i.test(trimmed)) {
        items.push({
          name: keyHintName || detectProvider(trimmed),
          langue: fallbackLang,
          qualite: '',
          url: trimmed,
          key: inheritedKey ?? defaultKey,
          index: String(idxFallback),
        });
      }
      return;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const item = raw as Record<string, unknown>;
    const name = String(
      item.name ?? item.server ?? item.label ?? item.title ?? (keyHintName || `Serveur ${idxFallback + 1}`),
    );
    const langue = String(item.lang ?? item.language ?? item.langue ?? fallbackLang ?? '');
    const qualite = String(item.quality ?? item.qualite ?? '');
    const direct =
      (typeof item.url === 'string' && item.url) ||
      (typeof item.embed === 'string' && item.embed) ||
      (typeof item.embed_url === 'string' && item.embed_url) ||
      (typeof item.iframe === 'string' && item.iframe) ||
      (typeof item.iframe_url === 'string' && item.iframe_url) ||
      (typeof item.src === 'string' && item.src) ||
      (typeof item.hls === 'string' && item.hls) ||
      (typeof item.link === 'string' && item.link) ||
      (typeof item.file === 'string' && item.file) ||
      null;

    const k =
      typeof item.k === 'string'
        ? item.k
        : typeof item.key === 'string'
          ? item.key
          : inheritedKey ?? defaultKey;
    const i =
      item.i !== undefined && item.i !== null
        ? String(item.i)
        : item.index !== undefined && item.index !== null
          ? String(item.index)
          : String(idxFallback);

    const hasPlayerHints =
      Boolean(direct) ||
      item.i !== undefined ||
      item.index !== undefined ||
      typeof item.k === 'string' ||
      typeof item.key === 'string' ||
      typeof item.server === 'string' ||
      typeof item.name === 'string' ||
      typeof item.label === 'string';

    if (hasPlayerHints) {
      items.push({
        name,
        langue,
        qualite,
        url: direct,
        key: k,
        index: i,
      });
    }
  };

  const visit = (node: unknown, fallbackLang = '', inheritedKey: string | null = null, depth = 0): void => {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) {
      node.forEach((entry, idx) => {
        if (Array.isArray(entry)) {
          visit(entry, fallbackLang, inheritedKey, depth + 1);
        } else {
          pushEntry(entry, fallbackLang, idx, inheritedKey);
        }
      });
      return;
    }

    if (typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    const localKey =
      typeof rec.k === 'string'
        ? rec.k
        : typeof rec.key === 'string'
          ? rec.key
          : inheritedKey;
    if (localKey && !defaultKey) {
      defaultKey = localKey;
    }

    // Si l'objet lui-même représente directement un seul item serveur
    if (
      typeof rec.url === 'string' ||
      typeof rec.embed === 'string' ||
      typeof rec.embed_url === 'string' ||
      typeof rec.iframe === 'string' ||
      typeof rec.hls === 'string'
    ) {
      pushEntry(rec, fallbackLang, items.length, localKey);
    }

    const visitedKeys = new Set<string>();
    for (const containerKey of RESOLVE_CONTAINER_KEYS) {
      if (rec[containerKey] !== undefined) {
        visitedKeys.add(containerKey);
        visit(rec[containerKey], fallbackLang, localKey, depth + 1);
      }
    }

    for (const [k, val] of Object.entries(rec)) {
      if (visitedKeys.has(k) || val === null || val === undefined) continue;
      const lowerKey = k.toLowerCase();
      if (NON_PLAYER_META_KEYS.has(lowerKey)) continue;

      if (RESOLVE_LANG_KEYS.has(lowerKey)) {
        if (Array.isArray(val)) {
          visit(val, k, localKey, depth + 1);
        } else if (typeof val === 'string') {
          pushEntry(val, k, items.length, localKey, '');
        } else if (typeof val === 'object') {
          const innerEntries = Object.entries(val as Record<string, unknown>);
          innerEntries.forEach(([serverKey, innerVal], idx) => {
            if (typeof innerVal === 'string' || (innerVal && typeof innerVal === 'object' && !Array.isArray(innerVal))) {
              pushEntry(innerVal, k, idx, localKey, serverKey);
            } else {
              visit(innerVal, k, localKey, depth + 1);
            }
          });
        }
        continue;
      }

      if (typeof val === 'string') {
        if (/^https?:\/\/|^\/[^/]/i.test(val.trim())) {
          pushEntry(val, fallbackLang, items.length, localKey, k);
        }
        continue;
      }

      if (Array.isArray(val)) {
        visit(val, fallbackLang, localKey, depth + 1);
      } else if (typeof val === 'object') {
        visit(val, fallbackLang, localKey, depth + 1);
      }
    }
  };

  visit(payload, '', null, 0);

  return {
    defaultKey,
    items,
    isCanonicalEmpty: items.length === 0 && isStrictlyEmptyResolveValue(payload),
  };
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
    const trimmedBody = bodyText.trim();

    if (contentType.includes('application/json') || trimmedBody.startsWith('{')) {
      try {
        const json = JSON.parse(trimmedBody) as Record<string, unknown>;
        const nested = json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : null;
        const jsonUrl =
          (typeof json.url === 'string' && json.url) ||
          (typeof json.embed === 'string' && json.embed) ||
          (typeof json.embed_url === 'string' && json.embed_url) ||
          (typeof json.iframe === 'string' && json.iframe) ||
          (typeof json.src === 'string' && json.src) ||
          (typeof json.hls === 'string' && json.hls) ||
          (typeof json.link === 'string' && json.link) ||
          (nested && typeof nested.url === 'string' && nested.url) ||
          (nested && typeof nested.embed === 'string' && nested.embed) ||
          (nested && typeof nested.hls === 'string' && nested.hls) ||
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
        if (typeof json.html === 'string') {
          const htmlUrls = extractEmbedUrlsFromScriptOrHtml(json.html, currentUrl).filter((u) =>
            isAllowedPlayerUrl(u),
          );
          if (htmlUrls[0]) {
            hops.push(htmlUrls[0]);
            if (!isWrapperUrl(htmlUrls[0], sourceOrigin)) {
              return { finalUrl: htmlUrls[0], hops };
            }
            currentUrl = htmlUrls[0];
            continue;
          }
        }
      } catch {
        // ignore invalid json and fall through to HTML/JS extractor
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
      warnings: [`Erreur réseau HTTP : ${formatFetchError(err)}`],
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

  if (pageRes.status === 429 && !playwrightFallback) {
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

  const diagnostics: ExtractionDiagnostics = {
    htmlTitle: parsed.htmlTitle,
    resolveUrl: null,
    resolveStatus: null,
    resolveBodySnippet: null,
    playwrightTriggered: false,
    playwrightSkipReason: null,
    capturedRequests: [],
    playerButtonsSample: parsed.playerButtonsSample,
  };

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

  // Appel API DLE (/engine/ajax/film_api.php?id=<newsid>) si site DataLife Engine détecté
  if (parsed.isDleSite && parsed.hints.pid) {
    const filmApiUrl = `${sourceOrigin}/engine/ajax/film_api.php?id=${encodeURIComponent(parsed.hints.pid)}`;
    diagnostics.resolveUrl = filmApiUrl;
    let apiRes: Response | null = null;
    let apiRawText = '';

    const fetchFilmApi = async (attempt: number) => {
      const callStarted = Date.now();
      const res = await fetchImpl(filmApiUrl, {
        headers: {
          ...buildHeaders(filmApiUrl, cookie, userAgent, parsedUrl.toString()),
          'X-Requested-With': 'XMLHttpRequest',
        },
        signal: AbortSignal.timeout(playTimeoutMs),
      });
      const txt = await res.text().catch(() => '');
      apiCalls.push({
        method: 'GET',
        url: filmApiUrl,
        status: res.status,
        durationMs: Date.now() - callStarted,
        note: attempt > 1 ? `dle-film-api-retry-${attempt}` : 'dle-film-api',
      });
      return { res, txt };
    };

    try {
      try {
        const firstTry = await fetchFilmApi(1);
        apiRes = firstTry.res;
        apiRawText = firstTry.txt;
      } catch {
        // En cas de timeout temporaire, retenter une fois après 1 seconde
        await new Promise((r) => setTimeout(r, 1000));
        const retryTry = await fetchFilmApi(2);
        apiRes = retryTry.res;
        apiRawText = retryTry.txt;
      }

      if (apiRes && (apiRes.status === 403 || apiRes.status === 429) && !apiRawText.startsWith('{')) {
        await new Promise((r) => setTimeout(r, 1500));
        const retryTry = await fetchFilmApi(2);
        apiRes = retryTry.res;
        apiRawText = retryTry.txt;
      }

      if (apiRes) {
        diagnostics.resolveStatus = apiRes.status;
        diagnostics.resolveBodySnippet = apiRawText.replace(/\s+/g, ' ').trim().slice(0, 240) || null;
      }

      if (apiRes && apiRes.ok && apiRawText) {
        const candidates: Array<{ url: string; label: string; lang: string; quality: string }> = [];
        const trimmed = apiRawText.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            const json = JSON.parse(trimmed) as unknown;
            if (json && typeof json === 'object' && !Array.isArray(json)) {
              const rec = json as Record<string, unknown>;
              const meta = rec.meta && typeof rec.meta === 'object' ? (rec.meta as Record<string, unknown>) : null;
              if (!parsed.film.poster_url && meta) {
                const affiche =
                  (typeof meta.affiche2 === 'string' && meta.affiche2) ||
                  (typeof meta.affiche === 'string' && meta.affiche) ||
                  null;
                if (affiche && /^https?:\/\//i.test(affiche.trim())) {
                  parsed.film.poster_url = affiche.trim();
                }
              }
            }
            const { items } = normalizeCoflixResolvePayload(json);
            for (const it of items) {
              if (it.url) {
                candidates.push({
                  url: it.url,
                  label: it.name,
                  lang: it.langue,
                  quality: it.qualite,
                });
              }
            }
          } catch {
            // fallback to script/html extraction below
          }
        }

        for (const extracted of extractEmbedUrlsFromScriptOrHtml(apiRawText, filmApiUrl)) {
          candidates.push({
            url: extracted,
            label: detectProvider(extracted),
            lang: '',
            quality: '',
          });
        }

        await mapPoolSettled(candidates, 6, async (cand) => {
          try {
            const abs = new URL(cand.url, filmApiUrl).toString();
            if (!isAllowedPlayerUrl(abs, cand.label)) return;

            if (isWrapperUrl(abs, sourceOrigin)) {
              const unwrapped = await resolveWrapperChain(abs, sourceOrigin, {
                cookie,
                userAgent,
                fetchImpl,
                timeoutMs: wrapperTimeoutMs,
                allowPrivateInTests,
                apiCalls,
              });
              if (unwrapped.finalUrl && isAllowedPlayerUrl(unwrapped.finalUrl, cand.label)) {
                addLecteur({
                  nom_serveur: cand.label || detectProvider(unwrapped.finalUrl),
                  fournisseur: detectProvider(unwrapped.finalUrl, cand.label),
                  langue: normalizeLangue(cand.lang || cand.label),
                  qualite: normalizeQualite(cand.quality || cand.label),
                  url_iframe: unwrapped.finalUrl,
                  statut: 'actif',
                  source_step: 'dle-film-api',
                  resolution_hops: [abs, ...unwrapped.hops],
                });
              }
            } else {
              addLecteur({
                nom_serveur: cand.label || detectProvider(abs),
                fournisseur: detectProvider(abs, cand.label),
                langue: normalizeLangue(cand.lang || cand.label),
                qualite: normalizeQualite(cand.quality || cand.label),
                url_iframe: abs,
                statut: 'actif',
                source_step: 'dle-film-api',
                resolution_hops: [abs],
              });
            }
          } catch {
            // ignore invalid url
          }
        });
      }
    } catch (err) {
      warnings.push(
        `Appel /engine/ajax/film_api.php échoué : ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Appel API REST /wp-json/coflix/v1/resolve si indices WordPress présents (hors site DLE)
  if (!parsed.isDleSite && (parsed.hints.tmdb_id || parsed.hints.pid || parsed.hints.tid)) {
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
    diagnostics.resolveUrl = resolveUrl;
    const resolveStarted = Date.now();
    try {
      const resolveRes = await fetchImpl(resolveUrl, {
        headers: buildHeaders(resolveUrl, cookie, userAgent, parsedUrl.toString()),
        signal: AbortSignal.timeout(playTimeoutMs),
      });
      diagnostics.resolveStatus = resolveRes.status;
      apiCalls.push({
        method: 'GET',
        url: resolveUrl,
        status: resolveRes.status,
        durationMs: Date.now() - resolveStarted,
      });

      const resolveRawText = await resolveRes.text().catch(() => '');
      diagnostics.resolveBodySnippet = resolveRawText.replace(/\s+/g, ' ').trim().slice(0, 240) || null;

      if (resolveRes.ok) {
        let resolveJson: unknown = null;
        try {
          resolveJson = JSON.parse(resolveRawText);
        } catch {
          resolveJson = null;
        }
        const { items, isCanonicalEmpty } = normalizeCoflixResolvePayload(resolveJson);
        if (resolveJson !== null && isCanonicalEmpty) {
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
                const trimmed = text.trim();
                if (ct.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('"')) {
                  try {
                    const parsedJson = JSON.parse(trimmed) as unknown;
                    if (typeof parsedJson === 'string' && parsedJson.trim()) {
                      candidateUrl = new URL(parsedJson.trim(), playUrl).toString();
                    } else if (parsedJson && typeof parsedJson === 'object') {
                      const j = parsedJson as Record<string, unknown>;
                      const nested =
                        j.data && typeof j.data === 'object' ? (j.data as Record<string, unknown>) : null;
                      const raw =
                        (typeof j.url === 'string' && j.url) ||
                        (typeof j.embed === 'string' && j.embed) ||
                        (typeof j.embed_url === 'string' && j.embed_url) ||
                        (typeof j.iframe === 'string' && j.iframe) ||
                        (typeof j.src === 'string' && j.src) ||
                        (typeof j.hls === 'string' && j.hls) ||
                        (typeof j.link === 'string' && j.link) ||
                        (nested && typeof nested.url === 'string' && nested.url) ||
                        (nested && typeof nested.embed === 'string' && nested.embed) ||
                        (nested && typeof nested.hls === 'string' && nested.hls) ||
                        null;
                      if (raw) {
                        candidateUrl = new URL(raw, playUrl).toString();
                      } else if (typeof j.html === 'string') {
                        const foundFromHtml = extractEmbedUrlsFromScriptOrHtml(j.html, playUrl);
                        if (foundFromHtml[0]) candidateUrl = foundFromHtml[0];
                      }
                    }
                  } catch {
                    const found = extractEmbedUrlsFromScriptOrHtml(text, playUrl);
                    if (found[0]) candidateUrl = found[0];
                  }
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
  if (!playwrightFallback) {
    diagnostics.playwrightSkipReason = 'PLAYWRIGHT_FALLBACK=false';
  } else if (lecteursMap.size > 0) {
    diagnostics.playwrightSkipReason = `${lecteursMap.size} lecteur(s) déjà trouvé(s) au Niveau A`;
  } else if (resolveReturnedEmptyList) {
    diagnostics.playwrightSkipReason = 'API /resolve a retourné une liste canonique vide';
  } else if (parsed.pageKind !== 'film' && parsed.pageKind !== 'episode' && !isCloudflare) {
    diagnostics.playwrightSkipReason = `pageKind=${parsed.pageKind}`;
  } else {
    diagnostics.playwrightTriggered = true;
    const ownedPool = options.playwrightPool ? null : new PlaywrightPool(1);
    const pool = options.playwrightPool ?? ownedPool!;
    const pwStart = Date.now();

    try {
      await pool.withPage(parsedUrl.toString(), cookie, userAgent, async (page) => {
        const interceptedUrls: Array<{ url: string; label: string }> = [];
        let signalSeq = 0;
        let finalFrameSignalSeq = 0;
        let sawProtectChallenge = false;
        let activeClickLabel = '';

        page.on('framenavigated', (frame) => {
          if (frame === page.mainFrame()) return;
          const fUrl = frame.url();
          if (!fUrl || !/^https?:\/\//i.test(fUrl)) return;
          const lower = fUrl.toLowerCase();
          if (lower.includes('/protect/') || lower.includes('challenge-platform') || lower.includes('turnstile')) {
            sawProtectChallenge = true;
            return;
          }
          if (!isAllowedPlayerUrl(fUrl, activeClickLabel)) return;

          if (diagnostics.capturedRequests.length < 25) {
            diagnostics.capturedRequests.push(`FRAME ${fUrl}`);
          }
          interceptedUrls.push({
            url: fUrl,
            label: activeClickLabel || detectProvider(fUrl),
          });
          signalSeq += 1;
          if (!isWrapperUrl(fUrl, sourceOrigin)) {
            finalFrameSignalSeq += 1;
          }
        });

        page.on('response', async (response) => {
          const rUrl = response.url();
          const lower = rUrl.toLowerCase();
          const status = response.status();
          const isPlayerNetwork =
            lower.includes('/wp-json/coflix/v1/resolve') ||
            lower.includes('/wp-json/coflix/v1/play') ||
            lower.includes('/wp-json/coflix/v1/hls') ||
            lower.includes('/engine/ajax/film_api.php') ||
            lower.includes('/engine/ajax/release-api.php') ||
            lower.includes('/protect/') ||
            lower.includes('_go.php') ||
            lower.includes('admin-ajax.php') ||
            lower.includes('embed.php') ||
            lower.includes('video.php') ||
            /\.(m3u8|mp4)(\?|$)/i.test(lower);

          if (!isPlayerNetwork) return;
          if (lower.includes('/protect/')) {
            sawProtectChallenge = true;
          }

          if (diagnostics.capturedRequests.length < 25) {
            diagnostics.capturedRequests.push(`${status} ${rUrl}`);
          }

          if (status >= 300 && status < 400) {
            const loc = response.headers()['location'];
            if (loc) {
              try {
                const absLoc = new URL(loc, rUrl).toString();
                interceptedUrls.push({ url: absLoc, label: activeClickLabel || detectProvider(absLoc) });
                signalSeq += 1;
                if (!isWrapperUrl(absLoc, sourceOrigin) && isAllowedPlayerUrl(absLoc)) {
                  finalFrameSignalSeq += 1;
                }
              } catch {
                // ignore invalid redirect
              }
            }
            return;
          }

          if (lower.includes('/wp-json/coflix/v1/hls') || /\.(m3u8|mp4)(\?|$)/i.test(lower)) {
            if (status >= 200 && status < 400) {
              interceptedUrls.push({ url: rUrl, label: activeClickLabel || 'Direct' });
              signalSeq += 1;
              finalFrameSignalSeq += 1;
            }
            return;
          }

          const text = await response.text().catch(() => '');
          if (!text) return;

          const trimmed = text.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              const json = JSON.parse(trimmed) as unknown;
              const { items } = normalizeCoflixResolvePayload(json);
              for (const it of items) {
                if (it.url) {
                  try {
                    const abs = new URL(it.url, rUrl).toString();
                    interceptedUrls.push({ url: abs, label: `${it.name} ${it.langue}`.trim() });
                    signalSeq += 1;
                  } catch {
                    // ignore invalid url
                  }
                }
              }
              if (json && typeof json === 'object' && !Array.isArray(json)) {
                const rec = json as Record<string, unknown>;
                const nested =
                  rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : null;
                for (const rawField of [
                  rec.url,
                  rec.embed,
                  rec.embed_url,
                  rec.iframe,
                  rec.src,
                  rec.hls,
                  rec.link,
                  nested?.url,
                  nested?.embed,
                  nested?.hls,
                ]) {
                  if (typeof rawField === 'string' && rawField.trim()) {
                    try {
                      const abs = new URL(rawField.trim(), rUrl).toString();
                      interceptedUrls.push({ url: abs, label: activeClickLabel || detectProvider(abs) });
                      signalSeq += 1;
                    } catch {
                      // ignore invalid url
                    }
                  }
                }
                if (typeof rec.html === 'string') {
                  for (const u of extractEmbedUrlsFromScriptOrHtml(rec.html, rUrl)) {
                    interceptedUrls.push({ url: u, label: activeClickLabel || detectProvider(u) });
                    signalSeq += 1;
                  }
                }
              }
            } catch {
              // ignore non-json body and proceed to HTML/script extractor below
            }
          }

          const extracted = extractEmbedUrlsFromScriptOrHtml(text, rUrl);
          for (const u of extracted) {
            interceptedUrls.push({ url: u, label: activeClickLabel || detectProvider(u) });
            signalSeq += 1;
          }
        });

        await page.goto(parsedUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });

        // Si une vérification Cloudflare est en cours ("Just a moment..."), attendre qu'elle passe (jusqu'à 18s)
        const isCfChallenge = await page
          .evaluate(() => {
            const t = (document.title || '').toLowerCase();
            return (
              t.includes('just a moment') ||
              t.includes('attention required') ||
              Boolean(document.querySelector('.cf-browser-verification, #challenge-running, #cf-turnstile'))
            );
          })
          .catch(() => false);

        if (isCfChallenge) {
          await page
            .waitForFunction(
              () => {
                const t = (document.title || '').toLowerCase();
                return (
                  !t.includes('just a moment') &&
                  !t.includes('attention required') &&
                  !document.querySelector('.cf-browser-verification, #challenge-running')
                );
              },
              { timeout: 18000 },
            )
            .catch(() => {});
          await page.waitForTimeout(1000);
        }

        // Attendre que le popup VIP ou les boutons /resolve / DLE apparaissent (jusqu'à 12s)
        await page
          .waitForSelector(
            'button#cf-vip-ok, #cf-vip-ok, .cfp-item, .cfp-menu-btn, .dooplay_player_option, button.player-option, .player-option, button.play-button, iframe[src]:not([id*="trailer"])',
            { timeout: 12000 },
          )
          .catch(() => {});

        // Fermer le popup bloquant initial (#cf-vip-ok "J'ai compris") s'il est présent
        const vipOkLocator = page.locator('button#cf-vip-ok, #cf-vip-ok').first();
        if ((await vipOkLocator.count().catch(() => 0)) > 0) {
          await vipOkLocator.click({ timeout: 1500 }).catch(() => {});
          await page.waitForTimeout(250);
        }

        // Laisser le XHR /resolve ou /film_api injecter les boutons serveurs si pas encore visibles
        await page
          .waitForSelector(
            '.cfp-item, .cfp-menu-btn, .dooplay_player_option, button.player-option, .player-option, button.play-button, iframe[src]:not([id*="trailer"])',
            { timeout: 6000 },
          )
          .catch(() => {});

        const getIframeSrcs = () =>
          page
            .evaluate(() =>
              Array.from(document.querySelectorAll('iframe'))
                .filter((f) => !(f.id || '').toLowerCase().includes('trailer'))
                .map((f) => f.getAttribute('src') || f.getAttribute('data-src') || '')
                .filter(Boolean),
            )
            .catch(() => [] as string[]);

        let turnstileWaitsUsed = 0;

        const waitReactiveSignal = async (
          prevSeq: number,
          prevFinalSeq: number,
          prevIframeCount: number,
          maxMs = 1200,
        ) => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            if (signalSeq > prevSeq) break;
            const currentIframes = await getIframeSrcs();
            if (currentIframes.length > prevIframeCount) break;
            await page.waitForTimeout(50);
          }

          // Si /protect/embed.php (Turnstile) vient de s'ouvrir et aucun lecteur final n'est encore arrivé, attendre jusqu'à 16s (max 2 fois par page)
          if (sawProtectChallenge && finalFrameSignalSeq === prevFinalSeq && turnstileWaitsUsed < 2) {
            turnstileWaitsUsed += 1;
            const turnstileDeadline = Date.now() + 16000;
            while (Date.now() < turnstileDeadline) {
              if (finalFrameSignalSeq > prevFinalSeq) return;
              await page.waitForTimeout(250);
            }
          }
        };

        // DLE (FSV1) : cliquer sur button.play-button en premier (charge souvent le lecteur principal sans Turnstile)
        const playBtnCount = await page.locator('button.play-button, .play-button').count().catch(() => 0);
        for (let pIdx = 0; pIdx < Math.min(playBtnCount, 2); pIdx += 1) {
          const pBtn = page.locator('button.play-button, .play-button').nth(pIdx);
          const pLabel = ((await pBtn.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
          activeClickLabel = pLabel || 'Lecteur Principal';
          const prevSeq = signalSeq;
          const prevFinalSeq = finalFrameSignalSeq;
          const beforeIframes = await getIframeSrcs();
          await pBtn.click({ timeout: 2000 }).catch(() => {});
          await waitReactiveSignal(prevSeq, prevFinalSeq, beforeIframes.length, 1500);
          for (const src of await getIframeSrcs()) {
            interceptedUrls.push({ url: src, label: activeClickLabel });
          }
        }

        const clickedSignatures = new Set<string>();
        const clickServerButtons = async (tabTag: string) => {
          const itemSelectors = [
            '.cfp-item.is-embed',
            '.cfp-item',
            '.dooplay_player_option',
            '.player-option',
          ];
          for (const selector of itemSelectors) {
            const count = await page.locator(selector).count().catch(() => 0);
            for (let idx = 0; idx < Math.min(count, 16); idx += 1) {
              const btn = page.locator(selector).nth(idx);
              const label = ((await btn.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
              const dataK = (await btn.getAttribute('data-k').catch(() => '')) ?? '';
              const dataI = (await btn.getAttribute('data-i').catch(() => '')) ?? '';
              const dataUrl = (await btn.getAttribute('data-url').catch(() => '')) ?? '';
              const sig =
                dataK && dataI
                  ? `k:${dataK}|i:${dataI}`
                  : dataUrl
                    ? `u:${dataUrl}`
                    : `${tabTag}|${label || idx}`;
              if (clickedSignatures.has(sig)) continue;
              clickedSignatures.add(sig);

              activeClickLabel = `${label} ${tabTag}`.trim();
              sawProtectChallenge = false;
              const prevSeq = signalSeq;
              const prevFinalSeq = finalFrameSignalSeq;
              const beforeIframes = await getIframeSrcs();
              await btn.click({ timeout: 2000 }).catch(() => {});
              await waitReactiveSignal(prevSeq, prevFinalSeq, beforeIframes.length, 1200);

              const iframeSrcs = await getIframeSrcs();
              for (const src of iframeSrcs) {
                interceptedUrls.push({ url: src, label: activeClickLabel });
              }
            }
          }
        };

        // Cliquer d'abord sur les boutons présents initialement
        await clickServerButtons('init');

        // Cliquer ensuite sur chaque onglet/menu cfp-menu-btn (VF, VOSTFR, etc.) puis sur les cfp-item révélés
        const menuCount = await page.locator('.cfp-menu-btn, button.cfp-menu-btn').count().catch(() => 0);
        for (let mIdx = 0; mIdx < Math.min(menuCount, 12); mIdx += 1) {
          const menuBtn = page.locator('.cfp-menu-btn, button.cfp-menu-btn').nth(mIdx);
          const menuLabel = ((await menuBtn.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
          activeClickLabel = menuLabel;
          sawProtectChallenge = false;
          const prevSeq = signalSeq;
          const prevFinalSeq = finalFrameSignalSeq;
          const beforeIframes = await getIframeSrcs();
          await menuBtn.click({ timeout: 2000 }).catch(() => {});
          await waitReactiveSignal(prevSeq, prevFinalSeq, beforeIframes.length, 800);

          const iframeSrcs = await getIframeSrcs();
          for (const src of iframeSrcs) {
            interceptedUrls.push({ url: src, label: menuLabel });
          }

          await clickServerButtons(menuLabel || `menu-${mIdx}`);
        }

        // Collecter aussi les iframes initiales / finales du DOM (hors trailers)
        const domIframes = await page.evaluate(() =>
          Array.from(document.querySelectorAll('iframe'))
            .filter((f) => !(f.id || '').toLowerCase().includes('trailer'))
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
    diagnostics,
  };
}

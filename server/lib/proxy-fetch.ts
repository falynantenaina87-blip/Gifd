import {
  Agent,
  type Dispatcher,
  ProxyAgent,
  Socks5ProxyAgent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from 'undici';

export interface PlaywrightProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

const dispatcherCache = new Map<string, Dispatcher>();
const proxyCooldownUntil = new Map<string, number>();
const proxyFailureCount = new Map<string, number>();
const loggedProxyFallbacks = new Set<string>();

let ipv4DirectAgent: Agent | undefined;

const PROXY_COOLDOWN_MS = 5 * 60_000;

function stripWrappingQuotes(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function normalizeProxyUrl(raw: string): string | null {
  const trimmed = stripWrappingQuotes(raw);
  if (!trimmed) return null;

  // Format courant Webshare / listes : host:port:username:password ou host:port
  if (!trimmed.includes('://')) {
    const parts = trimmed.split(':');
    if (parts.length >= 4 && parts[0] && !parts[0].includes('@') && /^\d{1,5}$/.test(parts[1])) {
      const host = parts[0];
      const port = parts[1];
      const user = parts[2] ?? '';
      const pass = parts.slice(3).join(':');
      const encodedUser = encodeURIComponent(user);
      const encodedPass = encodeURIComponent(pass);
      return `http://${encodedUser}:${encodedPass}@${host}:${port}`;
    }
    if (parts.length === 2 && parts[0] && !parts[0].includes('@') && /^\d{1,5}$/.test(parts[1])) {
      return `http://${parts[0]}:${parts[1]}`;
    }
  }

  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    const protocol = parsed.protocol.toLowerCase();
    if (
      protocol !== 'http:' &&
      protocol !== 'https:' &&
      protocol !== 'socks4:' &&
      protocol !== 'socks4a:' &&
      protocol !== 'socks5:' &&
      protocol !== 'socks5h:'
    ) {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function parseProxyList(
  rawProxy = process.env.SOURCE_PROXY_URL ??
    process.env.HTTPS_PROXY ??
    process.env.HTTP_PROXY ??
    '',
): string[] {
  const cleaned = stripWrappingQuotes(rawProxy);
  if (!cleaned) return [];

  const tokens = cleaned
    .split(/[\r\n,;]+/)
    .map((t) => normalizeProxyUrl(t))
    .filter((t): t is string => Boolean(t));

  return Array.from(new Set(tokens));
}

export function parseProxyConfig(
  rawProxy = process.env.SOURCE_PROXY_URL ??
    process.env.HTTPS_PROXY ??
    process.env.HTTP_PROXY ??
    '',
): PlaywrightProxyConfig | undefined {
  const list = parseProxyList(rawProxy);
  const first = list[0];
  if (!first) {
    const fallback = stripWrappingQuotes(rawProxy);
    return fallback ? { server: fallback } : undefined;
  }
  return proxyUrlToPlaywrightConfig(first);
}

export function proxyUrlToPlaywrightConfig(proxyUrl: string): PlaywrightProxyConfig | undefined {
  const normalized = normalizeProxyUrl(proxyUrl) ?? stripWrappingQuotes(proxyUrl);
  if (!normalized) return undefined;
  try {
    const parsed = new URL(normalized);
    const config: PlaywrightProxyConfig = {
      server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`,
    };
    if (parsed.username) config.username = decodeURIComponent(parsed.username);
    if (parsed.password) config.password = decodeURIComponent(parsed.password);
    return config;
  } catch {
    return { server: normalized };
  }
}

export function redactProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      return `${parsed.protocol}//***@${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
    }
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return proxyUrl.replace(/\/\/[^/@]+@/, '//***@');
  }
}

export function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);

  const details: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  let depth = 0;

  while (current && depth < 6 && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      const rec = current as Error & {
        code?: string;
        errno?: string | number;
        syscall?: string;
        address?: string;
        port?: number;
        errors?: unknown[];
      };

      const parts: string[] = [];
      if (rec.message && rec.message !== 'fetch failed') {
        parts.push(rec.message);
      } else if (depth === 0) {
        parts.push('fetch failed');
      }
      if (rec.code && !parts.some((p) => p.includes(String(rec.code)))) {
        parts.push(`code=${rec.code}`);
      }
      if (rec.address) {
        parts.push(`addr=${rec.address}${rec.port ? `:${rec.port}` : ''}`);
      }

      if (parts.length > 0) {
        const joined = parts.join(' ');
        if (!details.includes(joined)) {
          details.push(joined);
        }
      }

      if (Array.isArray(rec.errors) && rec.errors.length > 0 && !rec.cause) {
        current = rec.errors[0];
      } else {
        current = rec.cause;
      }
    } else {
      const str = String(current);
      if (str && !details.includes(str)) details.push(str);
      break;
    }
    depth += 1;
  }

  return details.join(' — ') || err.message || 'Erreur réseau inconnue';
}

export function isProxyTransportError(err: unknown): boolean {
  const formatted = formatFetchError(err).toLowerCase();
  return (
    formatted.includes('proxy') ||
    formatted.includes('tunnel') ||
    formatted.includes('err_tunnel_connection_failed') ||
    formatted.includes('err_proxy_connection_failed') ||
    formatted.includes('err_socks_connection_failed') ||
    formatted.includes('econnrefused') ||
    formatted.includes('econnreset') ||
    formatted.includes('etimedout') ||
    formatted.includes('enotfound') ||
    formatted.includes('ehostunreach') ||
    formatted.includes('enetunreach') ||
    formatted.includes('und_err_connect_timeout') ||
    formatted.includes('und_err_socket') ||
    formatted.includes('socket hang up') ||
    formatted.includes('407')
  );
}

function isStrictProxyMode(): boolean {
  const raw = (process.env.SOURCE_PROXY_STRICT ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'oui';
}

export function resetProxyHealthState(): void {
  proxyCooldownUntil.clear();
  proxyFailureCount.clear();
  loggedProxyFallbacks.clear();
}

export function getProxyDispatcher(
  rawProxy = process.env.SOURCE_PROXY_URL ??
    process.env.HTTPS_PROXY ??
    process.env.HTTP_PROXY ??
    '',
): Dispatcher | undefined {
  const proxies = parseProxyList(rawProxy);
  const first = proxies[0];
  if (!first) return undefined;

  const cached = dispatcherCache.get(first);
  if (cached) return cached;

  let dispatcher: Dispatcher;
  if (/^socks5h?:\/\//i.test(first)) {
    dispatcher = new Socks5ProxyAgent(first);
  } else if (/^https?:\/\//i.test(first)) {
    dispatcher = new ProxyAgent(first);
  } else {
    return undefined;
  }

  dispatcherCache.set(first, dispatcher);
  return dispatcher;
}

function getIpv4DirectAgent(): Agent {
  if (!ipv4DirectAgent) {
    ipv4DirectAgent = new Agent({
      connect: {
        family: 4,
        timeout: 15_000,
      },
    });
  }
  return ipv4DirectAgent;
}

async function runUndiciFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  dispatcher: Dispatcher,
): Promise<Response> {
  const target = typeof input === 'string' || input instanceof URL ? input : input.url;
  const undiciInit: UndiciRequestInit = {
    method: init?.method,
    headers: init?.headers as UndiciRequestInit['headers'],
    body: init?.body as UndiciRequestInit['body'],
    redirect: init?.redirect,
    signal: init?.signal ?? undefined,
    dispatcher,
  };
  return (await undiciFetch(target, undiciInit)) as unknown as Response;
}

async function directFetchWithIpv4Fallback(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err) {
    // Si l'appelant a déjà annulé le signal (timeout global), ne pas relancer
    if (init?.signal?.aborted) {
      throw err;
    }
    const detail = formatFetchError(err).toLowerCase();
    const shouldRetryIpv4 =
      detail.includes('enetunreach') ||
      detail.includes('ehostunreach') ||
      detail.includes('etimedout') ||
      detail.includes('und_err_connect_timeout') ||
      detail.includes('eai_again');
    if (!shouldRetryIpv4) {
      throw err;
    }
    return await runUndiciFetch(input, init, getIpv4DirectAgent());
  }
}

export const proxiedFetch: typeof fetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const proxies = parseProxyList();
  if (proxies.length === 0) {
    return directFetchWithIpv4Fallback(input, init);
  }

  const now = Date.now();
  const activeProxies = proxies.filter((p) => (proxyCooldownUntil.get(p) ?? 0) <= now);
  let lastProxyError: unknown = null;

  for (const proxyUrl of activeProxies) {
    const dispatcher = getProxyDispatcher(proxyUrl);
    if (!dispatcher) continue;

    try {
      const res = await runUndiciFetch(input, init, dispatcher);
      proxyFailureCount.set(proxyUrl, 0);
      return res;
    } catch (err) {
      lastProxyError = err;
      if (init?.signal?.aborted) {
        throw err;
      }

      const failures = (proxyFailureCount.get(proxyUrl) ?? 0) + 1;
      proxyFailureCount.set(proxyUrl, failures);
      if (failures >= 2) {
        proxyCooldownUntil.set(proxyUrl, Date.now() + PROXY_COOLDOWN_MS);
      }

      const redacted = redactProxyUrl(proxyUrl);
      if (!loggedProxyFallbacks.has(redacted)) {
        loggedProxyFallbacks.add(redacted);
        console.warn(
          `[Proxy] Échec connexion via ${redacted} (${formatFetchError(err)})` +
            (isStrictProxyMode() ? ' [mode strict, pas de bascule directe]' : ' — tentative de bascule...'),
        );
      }
    }
  }

  if (isStrictProxyMode()) {
    throw lastProxyError ?? new Error('Tous les proxies configurés sont indisponibles.');
  }

  try {
    return await directFetchWithIpv4Fallback(input, init);
  } catch (directErr) {
    if (lastProxyError) {
      const combined = new Error(
        `Proxy (${formatFetchError(lastProxyError)}) puis direct (${formatFetchError(directErr)})`,
      );
      throw combined;
    }
    throw directErr;
  }
}) as typeof fetch;

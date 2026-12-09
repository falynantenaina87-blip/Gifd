import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';

let cachedProxyUrl: string | null = null;
let cachedDispatcher: ProxyAgent | undefined;

export function getProxyDispatcher(
  rawProxy = process.env.SOURCE_PROXY_URL ?? process.env.HTTPS_PROXY ?? '',
): ProxyAgent | undefined {
  const trimmed = rawProxy.trim();
  if (!trimmed) return undefined;

  if (!/^https?:\/\//i.test(trimmed)) {
    // Les proxies SOCKS5 sont gérés nativement par Playwright, pas par undici ProxyAgent
    return undefined;
  }

  if (cachedProxyUrl === trimmed && cachedDispatcher) {
    return cachedDispatcher;
  }

  cachedProxyUrl = trimmed;
  cachedDispatcher = new ProxyAgent(trimmed);
  return cachedDispatcher;
}

export const proxiedFetch: typeof fetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const dispatcher = getProxyDispatcher();
  if (!dispatcher) {
    return fetch(input, init);
  }

  const target = typeof input === 'string' || input instanceof URL ? input : input.url;
  const undiciInit: UndiciRequestInit = {
    method: init?.method,
    headers: init?.headers as UndiciRequestInit['headers'],
    body: init?.body as UndiciRequestInit['body'],
    redirect: init?.redirect,
    signal: init?.signal ?? undefined,
    dispatcher,
  };

  return undiciFetch(target, undiciInit) as unknown as Response;
}) as typeof fetch;

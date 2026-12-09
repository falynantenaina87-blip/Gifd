/**
 * Déballeur statique sécurisé (sans eval) pour les scripts Dean Edwards P.A.C.K.E.R.
 * et extracteur d'URLs embarquées (atob, redirections JS, balises iframe).
 */

function encodeBaseN(num: number, radix: number): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const prefix = num < radix ? '' : encodeBaseN(Math.floor(num / radix), radix);
  const rem = num % radix;
  if (rem > 35) {
    return prefix + String.fromCharCode(rem + 29);
  }
  return prefix + alphabet[rem];
}

export function unpackDeanEdwards(packedCode: string): string | null {
  const match = packedCode.match(
    /eval\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{[\s\S]*?\}\s*\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(\s*(['"])\|\7\s*\)/i,
  );
  if (!match) return null;

  const payload = match[2]
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
  const radix = Number.parseInt(match[3], 10);
  let count = Number.parseInt(match[4], 10);
  const dict = match[6].split('|');

  if (!Number.isFinite(radix) || radix < 2 || radix > 62 || !Number.isFinite(count)) {
    return null;
  }

  const map = new Map<string, string>();
  while (count > 0) {
    count -= 1;
    const token = encodeBaseN(count, radix);
    map.set(token, dict[count] && dict[count].length > 0 ? dict[count] : token);
  }

  return payload.replace(/\b\w+\b/g, (word) => map.get(word) ?? word);
}

export function decodeAtobCalls(input: string): string[] {
  const results: string[] = [];
  const regex = /atob\(\s*(['"`])([A-Za-z0-9+/=]+)\1\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(input)) !== null) {
    try {
      const decoded = Buffer.from(m[2], 'base64').toString('utf8').trim();
      if (decoded && /^https?:\/\//i.test(decoded)) {
        results.push(decoded);
      } else if (decoded && decoded.includes('http')) {
        results.push(decoded);
      }
    } catch {
      // Ignore malformed base64
    }
  }
  return results;
}

export function extractEmbedUrlsFromScriptOrHtml(content: string, baseUrl?: string): string[] {
  const candidates = new Set<string>();

  // 1. Tenter de déballer les blocs P.A.C.K.E.R. et déséchapper les \/ (JSON/PHP)
  const unpacked = unpackDeanEdwards(content);
  const corpus = (unpacked ? `${content}\n${unpacked}` : content).replace(/\\\//g, '/');

  // 2. Décoder les appels atob(...)
  for (const decoded of decodeAtobCalls(corpus)) {
    const urls = decoded.match(/https?:\/\/[^\s"'<>\\)]+/gi);
    if (urls) {
      for (const u of urls) candidates.add(u);
    }
  }

  // 3. Extraire <iframe src="..."> ou data-src
  const iframeRegex = /<iframe[^>]+(?:src|data-src|data-lazy-src)=['"]([^'"]+)['"]/gi;
  let m: RegExpExecArray | null;
  while ((m = iframeRegex.exec(corpus)) !== null) {
    candidates.add(m[1]);
  }

  // 4. Redirections JS courantes (location.href, location.replace, window.open)
  const jsRedirectRegex =
    /(?:window\.)?(?:location(?:\.href)?\s*=|location\.replace\(|window\.open\()\s*['"]([^'"]+)['"]/gi;
  while ((m = jsRedirectRegex.exec(corpus)) !== null) {
    candidates.add(m[1]);
  }

  // 5. Sources directes (file: "...", src: "...", url: "...", hls: "...", .m3u8, .mp4)
  const directMediaRegex =
    /(?:file|src|url|embed|embed_url|iframe_url|player_url|hls|stream|link)\s*[:=]\s*['"]((?:https?:)?\/\/[^'"]+|\/wp-json\/[^'"]+)['"]/gi;
  while ((m = directMediaRegex.exec(corpus)) !== null) {
    candidates.add(m[1]);
  }

  const coflixHlsOrWrapperRegex =
    /['"]((?:https?:\/\/[^'"]+)?\/wp-json\/coflix\/v1\/hls\?[^'"]+|(?:https?:\/\/[^'"]+|\/)?(?:embed|video)\.php\?[^'"]+)['"]/gi;
  while ((m = coflixHlsOrWrapperRegex.exec(corpus)) !== null) {
    candidates.add(m[1]);
  }

  const streamRegex = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi;
  while ((m = streamRegex.exec(corpus)) !== null) {
    candidates.add(m[0]);
  }

  const normalized: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim().replace(/\\\//g, '/');
    if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('about:')) {
      continue;
    }
    try {
      const resolved = baseUrl ? new URL(trimmed, baseUrl).toString() : new URL(trimmed).toString();
      normalized.push(resolved);
    } catch {
      // Ignore relative/invalid if no baseUrl
    }
  }

  return Array.from(new Set(normalized));
}

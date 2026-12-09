import { normalizeLastmod } from './url-filters';

export interface SitemapItem {
  loc: string;
  lastmod: string | null;
}

export interface ParsedSitemapResult {
  kind: 'index' | 'urlset';
  items: SitemapItem[];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTagValue(block: string, tagName: string): string | null {
  const regex = new RegExp(`<${tagName}[^>]*>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</${tagName}>`, 'i');
  const match = block.match(regex);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? '';
  const cleaned = decodeXmlEntities(raw);
  return cleaned || null;
}

/**
 * Parseur XML en streaming léger par blocs (<sitemap> et <url>)
 * consommant un ReadableStream<Uint8Array> sans charger tout le XML en DOM.
 */
export async function parseSitemapStream(
  stream: ReadableStream<Uint8Array>,
  onItem?: (item: SitemapItem, kind: 'index' | 'urlset') => Promise<void> | void,
): Promise<ParsedSitemapResult> {
  const decoder = new TextDecoder('utf-8');
  const reader = stream.getReader();
  const items: SitemapItem[] = [];
  let kind: 'index' | 'urlset' = 'urlset';
  let buffer = '';

  const processBuffer = async (flushAll: boolean) => {
    if (buffer.includes('<sitemapindex')) {
      kind = 'index';
    }

    const tagName = kind === 'index' ? 'sitemap' : 'url';
    const openTag = `<${tagName}`;
    const closeTag = `</${tagName}>`;

    while (true) {
      const startIdx = buffer.indexOf(openTag);
      if (startIdx === -1) {
        if (!flushAll && buffer.length > 4096) {
          buffer = buffer.slice(-512);
        }
        break;
      }

      const endIdx = buffer.indexOf(closeTag, startIdx);
      if (endIdx === -1) {
        if (startIdx > 0) {
          buffer = buffer.slice(startIdx);
        }
        break;
      }

      const blockEnd = endIdx + closeTag.length;
      const block = buffer.slice(startIdx, blockEnd);
      buffer = buffer.slice(blockEnd);

      const loc = extractTagValue(block, 'loc');
      if (loc) {
        const lastmod = normalizeLastmod(extractTagValue(block, 'lastmod'));
        const item: SitemapItem = { loc, lastmod };
        items.push(item);
        if (onItem) {
          await onItem(item, kind);
        }
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        await processBuffer(true);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      await processBuffer(false);
    }
  } finally {
    reader.releaseLock();
  }

  return { kind, items };
}

export async function parseSitemapString(xml: string): Promise<ParsedSitemapResult> {
  const bytes = new TextEncoder().encode(xml);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split in small chunks to exercise streaming boundaries consistently
      const chunkSize = 1024;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, i + chunkSize));
      }
      controller.close();
    },
  });
  return parseSitemapStream(stream);
}

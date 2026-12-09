export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      await worker(items[idx], idx);
    }
  });

  await Promise.all(runners);
}

export async function mapPoolSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return [];
  const results = new Array<PromiseSettledResult<R>>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  });

  await Promise.all(runners);
  return results;
}

export function hashStringFnv1a(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function selectShardEntries<T extends { url: string }>(
  rows: readonly T[],
  shardIndex: number,
  shardTotal: number,
  limit: number,
): T[] {
  if (shardTotal <= 1) {
    return rows.slice(0, limit);
  }
  const safeIndex = Math.min(Math.max(shardIndex, 0), shardTotal - 1);
  const selected: T[] = [];
  for (const row of rows) {
    if (hashStringFnv1a(row.url) % shardTotal === safeIndex) {
      selected.push(row);
      if (selected.length >= limit) break;
    }
  }
  return selected;
}

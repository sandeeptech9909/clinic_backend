type Entry<T> = { value: Promise<T>; expiresAt: number };

/**
 * Tiny in-process cache that also coalesces concurrent loads.
 * Failed loads are not cached.
 */
export function createTtlCache<T>(ttlMs: number, maxEntries = 500) {
  const entries = new Map<string, Entry<T>>();

  return {
    get(key: string, load: () => Promise<T>): Promise<T> {
      const now = Date.now();
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now) return hit.value;

      if (entries.size >= maxEntries) {
        for (const [entryKey, entry] of entries) {
          if (entry.expiresAt <= now) entries.delete(entryKey);
        }
        if (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
      }

      const value = load().catch((error: unknown) => {
        entries.delete(key);
        throw error;
      });
      entries.set(key, { value, expiresAt: now + ttlMs });
      return value;
    },
    delete(key: string) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
  };
}

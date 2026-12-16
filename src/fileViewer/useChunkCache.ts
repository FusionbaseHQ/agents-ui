import React from "react";

// Range reads return raw bytes; a short read (fewer bytes than requested) means
// the file ended at/within this range.
export type ReadRangeFn = (path: string, offset: number, length: number) => Promise<Uint8Array>;

export type RangeChunk = { bytes: Uint8Array; eof: boolean };

// Per-mount, offset-keyed LRU cache of decoded chunks with in-flight dedup.
// Scoped to the component instance, so a file change (which remounts the viewer
// via its key) starts with a fresh cache — no cross-file staleness. Tier 2's
// shared viewer layer can lift this into a cross-viewer cache with explicit
// invalidation; until then this removes redundant re-fetches on scroll-back and
// collapses concurrent reads of the same offset into one IPC call.
export function useChunkCache(maxBytes = 8 * 1024 * 1024) {
  const cacheRef = React.useRef(new Map<string, { chunk: RangeChunk; touched: number }>());
  const inflightRef = React.useRef(new Map<string, Promise<RangeChunk>>());
  const bytesRef = React.useRef(0);
  const clockRef = React.useRef(0);

  return React.useCallback(
    (readRange: ReadRangeFn, path: string, offset: number, length: number, cacheGeneration = 0): Promise<RangeChunk> => {
      const need = Math.max(0, length); // requested span
      const cacheKey = `${cacheGeneration}:${path}:${offset}`;
      const hit = cacheRef.current.get(cacheKey);
      if (hit && (hit.chunk.eof || hit.chunk.bytes.length >= need)) {
        hit.touched = ++clockRef.current;
        return Promise.resolve(hit.chunk);
      }
      const inflightKey = `${cacheKey}:${need}`;
      const pending = inflightRef.current.get(inflightKey);
      if (pending) return pending;
      const p = (async () => {
        const bytes = await readRange(path, offset, length);
        const chunk: RangeChunk = { bytes, eof: bytes.length < length };
        const prev = cacheRef.current.get(cacheKey);
        if (!prev || chunk.bytes.length >= prev.chunk.bytes.length || chunk.eof) {
          if (prev) bytesRef.current -= prev.chunk.bytes.length;
          cacheRef.current.set(cacheKey, { chunk, touched: ++clockRef.current });
          bytesRef.current += chunk.bytes.length;
        }
        while (bytesRef.current > maxBytes && cacheRef.current.size > 1) {
          let oldestKey: string | null = null;
          let oldest = Number.POSITIVE_INFINITY;
          for (const [key, value] of cacheRef.current) {
            if (value.touched < oldest) {
              oldest = value.touched;
              oldestKey = key;
            }
          }
          if (oldestKey == null) break;
          bytesRef.current -= cacheRef.current.get(oldestKey)!.chunk.bytes.length;
          cacheRef.current.delete(oldestKey);
        }
        return chunk;
      })().finally(() => inflightRef.current.delete(inflightKey));
      inflightRef.current.set(inflightKey, p);
      return p;
    },
    [maxBytes],
  );
}

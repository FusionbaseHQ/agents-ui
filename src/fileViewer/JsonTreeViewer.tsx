import React from "react";
import { readAllText } from "./readText";
import type { ReadRangeFn } from "./useChunkCache";

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const CHILDREN_PAGE_SIZE = 200;

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

type JsonSearchIndex = {
  directMatches: Set<string>;
  subtreeMatches: Set<string>;
  matchCount: number;
};

const EMPTY_SEARCH_INDEX: JsonSearchIndex = {
  directMatches: new Set(),
  subtreeMatches: new Set(),
  matchCount: 0,
};

function summarize(value: JsonValue): string {
  if (Array.isArray(value)) return `[] ${value.length}`;
  if (value && typeof value === "object") return `{} ${Object.keys(value).length}`;
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function pathForChild(parentPath: string, key: string, parentIsArray: boolean): string {
  if (parentIsArray) return `${parentPath}[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return parentPath === "$" ? `$.${key}` : `${parentPath}.${key}`;
  return `${parentPath}[${JSON.stringify(key)}]`;
}

// Single O(N) pass over the JSON tree to compute both direct match paths and
// ancestor paths that contain matches, replacing O(N * depth) per-node scans.
function buildJsonSearchIndex(root: JsonValue, query: string): JsonSearchIndex {
  const q = query.trim().toLowerCase();
  if (!q) return EMPTY_SEARCH_INDEX;

  const directMatches = new Set<string>();
  const subtreeMatches = new Set<string>();
  let matchCount = 0;

  const visit = (name: string | null, value: JsonValue, path: string): boolean => {
    const isContainer = value !== null && typeof value === "object";
    let direct = false;
    if (name !== null && name.toLowerCase().includes(q)) {
      direct = true;
    } else if (!isContainer && summarize(value).toLowerCase().includes(q)) {
      direct = true;
    }
    if (direct) {
      directMatches.add(path);
      matchCount += 1;
    }

    let childMatched = false;
    if (isContainer) {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const k = String(i);
          if (visit(k, value[i], pathForChild(path, k, true))) {
            childMatched = true;
          }
        }
      } else {
        for (const [k, v] of Object.entries(value)) {
          if (visit(k, v, pathForChild(path, k, false))) {
            childMatched = true;
          }
        }
      }
    }

    if (direct || childMatched) {
      subtreeMatches.add(path);
      return true;
    }
    return false;
  };

  visit(null, root, "$");
  return { directMatches, subtreeMatches, matchCount };
}

function copyText(value: string): void {
  if (!navigator.clipboard) return;
  void navigator.clipboard.writeText(value).catch(() => {});
}

const JsonNode = React.memo(function JsonNode({
  name,
  value,
  depth,
  path,
  hasQuery,
  searchIndex,
  expandSignal,
  collapseSignal,
}: {
  name: string | null;
  value: JsonValue;
  depth: number;
  path: string;
  hasQuery: boolean;
  searchIndex: JsonSearchIndex;
  expandSignal: number;
  collapseSignal: number;
}) {
  const isContainer = value !== null && typeof value === "object";
  const [open, setOpen] = React.useState(depth < 2);
  const [visibleLimit, setVisibleLimit] = React.useState(CHILDREN_PAGE_SIZE);

  const directMatch = hasQuery && searchIndex.directMatches.has(path);
  const subtreeMatch = hasQuery && searchIndex.subtreeMatches.has(path);
  const valueClass =
    value === null ? "jsonNull" : typeof value === "number" ? "jsonNumber" : typeof value === "boolean" ? "jsonBool" : typeof value === "string" ? "jsonString" : "";

  React.useEffect(() => {
    if (expandSignal > 0 && isContainer) setOpen(true);
  }, [expandSignal, isContainer]);

  React.useEffect(() => {
    if (collapseSignal > 0 && isContainer) {
      setOpen(depth < 1);
      setVisibleLimit(CHILDREN_PAGE_SIZE);
    }
  }, [collapseSignal, depth, isContainer]);

  React.useEffect(() => {
    if (hasQuery && subtreeMatch && isContainer) setOpen(true);
  }, [hasQuery, isContainer, subtreeMatch]);

  const entries = React.useMemo(() => {
    if (!isContainer || !open) return [];
    return Array.isArray(value)
      ? value.map((v, i) => [String(i), v] as const)
      : Object.entries(value);
  }, [isContainer, open, value]);

  const containerCount = isContainer
    ? Array.isArray(value)
      ? value.length
      : Object.keys(value).length
    : 0;

  // When searching, prioritize matching children so deep matches in huge arrays
  // remain visible within the paginated window.
  const displayedEntries = React.useMemo(() => {
    if (!entries.length) return [];
    const parentIsArray = Array.isArray(value);
    if (hasQuery) {
      const matching = entries.filter(([k]) =>
        searchIndex.subtreeMatches.has(pathForChild(path, k, parentIsArray)),
      );
      if (matching.length > 0) return matching.slice(0, visibleLimit);
    }
    return entries.slice(0, visibleLimit);
  }, [entries, hasQuery, path, searchIndex, value, visibleLimit]);

  const totalForPagination = React.useMemo(() => {
    if (!entries.length) return 0;
    if (!hasQuery) return entries.length;
    const parentIsArray = Array.isArray(value);
    const matchingCount = entries.reduce(
      (acc, [k]) => acc + (searchIndex.subtreeMatches.has(pathForChild(path, k, parentIsArray)) ? 1 : 0),
      0,
    );
    return matchingCount > 0 ? matchingCount : entries.length;
  }, [entries, hasQuery, path, searchIndex, value]);

  const remaining = Math.max(0, totalForPagination - displayedEntries.length);

  return (
    <div className="jsonNode" style={{ paddingLeft: depth ? 14 : 0 }}>
      <div
        className={`jsonRow ${directMatch ? "jsonRowMatch" : ""}`}
        onClick={isContainer ? () => setOpen((o) => !o) : undefined}
        style={{ cursor: isContainer ? "pointer" : "default" }}
      >
        {isContainer ? <span className="jsonToggle">{open ? "▾" : "▸"}</span> : <span className="jsonToggle" />}
        {name != null ? <span className="jsonKey">{name}: </span> : null}
        {isContainer ? (
          <span className="jsonMuted">{Array.isArray(value) ? `Array(${containerCount})` : `Object(${containerCount})`}</span>
        ) : (
          <span className={valueClass}>{summarize(value)}</span>
        )}
        <button
          type="button"
          className="jsonPathButton"
          title={`Copy ${path}`}
          onClick={(event) => {
            event.stopPropagation();
            copyText(path);
          }}
        >
          {path}
        </button>
      </div>
      {isContainer && open ? (
        <>
          {displayedEntries.map(([k, v]) => (
            <JsonNode
              key={k}
              name={k}
              value={v}
              depth={depth + 1}
              path={pathForChild(path, k, Array.isArray(value))}
              hasQuery={hasQuery}
              searchIndex={searchIndex}
              expandSignal={expandSignal}
              collapseSignal={collapseSignal}
            />
          ))}
          {remaining > 0 ? (
            <div className="jsonNode" style={{ paddingLeft: 14 }}>
              <button
                type="button"
                className="btnSmall"
                onClick={() => setVisibleLimit((limit) => limit + CHILDREN_PAGE_SIZE)}
              >
                Show {Math.min(remaining, CHILDREN_PAGE_SIZE)} more ({remaining} remaining)
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
});

export default function JsonTreeViewer({
  path,
  size,
  readRange,
  onOpenBytes,
}: {
  path: string;
  size: number;
  readRange: ReadRangeFn;
  onOpenBytes: () => void;
}) {
  const [parsed, setParsed] = React.useState<{ value: JsonValue } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const deferredQuery = React.useDeferredValue(query);
  const [expandSignal, setExpandSignal] = React.useState(0);
  const [collapseSignal, setCollapseSignal] = React.useState(0);

  React.useEffect(() => {
    let cancelled = false;
    setParsed(null);
    setError(null);
    if (size > MAX_JSON_BYTES) {
      setError("File is too large to parse as a tree.");
      return;
    }
    void (async () => {
      try {
        const text = await readAllText(readRange, path, size, () => cancelled);
        if (cancelled) return;
        setParsed({ value: JSON.parse(text) as JsonValue });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, readRange, size]);

  const searchIndex = React.useMemo(
    () => (parsed ? buildJsonSearchIndex(parsed.value, deferredQuery) : EMPTY_SEARCH_INDEX),
    [parsed, deferredQuery],
  );
  const hasQuery = deferredQuery.trim().length > 0;

  if (error) {
    return (
      <div className="fileViewerCenter">
        <div className="fileViewerTitle">Not valid JSON</div>
        <div className="fileViewerMuted" title={error}>
          {error}
        </div>
        <button type="button" className="btnSmall" onClick={onOpenBytes}>
          Open bytes
        </button>
      </div>
    );
  }
  if (!parsed) {
    return (
      <div className="fileViewerCenter">
        <div className="fileViewerTitle">Loading…</div>
      </div>
    );
  }
  return (
    <div className="jsonTreeViewer">
      <div className="fileViewerToolbar">
        <span>JSON</span>
        <input
          className="fileViewerInput fileViewerSearchInput"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="search keys/values"
        />
        {query.trim() ? <span className="fileViewerMuted">{searchIndex.matchCount} matches</span> : null}
        <span className="pdfViewerSpacer" />
        <button type="button" className="btnSmall" onClick={() => setExpandSignal((value) => value + 1)}>
          Expand all
        </button>
        <button type="button" className="btnSmall" onClick={() => setCollapseSignal((value) => value + 1)}>
          Collapse
        </button>
        <button type="button" className="btnSmall" onClick={onOpenBytes}>
          Open bytes
        </button>
      </div>
      <div className="jsonTreeBody">
        <JsonNode
          name={null}
          value={parsed.value}
          depth={0}
          path="$"
          hasQuery={hasQuery}
          searchIndex={searchIndex}
          expandSignal={expandSignal}
          collapseSignal={collapseSignal}
        />
      </div>
    </div>
  );
}

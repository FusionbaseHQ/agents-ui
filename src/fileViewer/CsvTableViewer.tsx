import React from "react";
import { readAllText } from "./readText";
import type { ReadRangeFn } from "./useChunkCache";

const MAX_CSV_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_COLUMNS = 200;
const ROW_HEIGHT = 24;
const ROW_OVERSCAN = 10;

// Minimal RFC-4180-ish parser: handles quoted fields, escaped quotes (""),
// and commas/newlines inside quotes. Delimiter is auto-detected (, ; or tab).
function parseCsv(
  text: string,
  delimiter: string,
  maxRows: number,
): { rows: string[][]; truncated: boolean; truncatedColumns: boolean; columnCount: number } {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let truncated = false;
  let truncatedColumns = false;
  let columnCount = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (row.length < MAX_COLUMNS) {
        row.push(field);
      } else {
        truncatedColumns = true;
      }
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (row.length < MAX_COLUMNS) {
        row.push(field);
      } else {
        truncatedColumns = true;
      }
      field = "";
      if (row.length > columnCount) columnCount = row.length;
      rows.push(row);
      row = [];
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
    } else {
      field += ch;
    }
  }
  if (!truncated && (field.length > 0 || row.length > 0)) {
    if (row.length < MAX_COLUMNS) {
      row.push(field);
    } else {
      truncatedColumns = true;
    }
    if (row.length > columnCount) columnCount = row.length;
    rows.push(row);
  }
  return { rows, truncated, truncatedColumns, columnCount };
}

function detectDelimiter(sample: string): string {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? "";
  const counts: Record<string, number> = {
    ",": (firstLine.match(/,/g) || []).length,
    ";": (firstLine.match(/;/g) || []).length,
    "\t": (firstLine.match(/\t/g) || []).length,
  };
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

export default function CsvTableViewer({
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
  const [data, setData] = React.useState<{
    rows: string[][];
    truncated: boolean;
    truncatedColumns: boolean;
    columnCount: number;
  } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const bodyRef = React.useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = React.useState({ scrollTop: 0, height: 600 });

  React.useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    if (size > MAX_CSV_BYTES) {
      setError("File is too large to render as a table.");
      return;
    }
    void (async () => {
      try {
        const text = await readAllText(readRange, path, size, () => cancelled);
        if (cancelled) return;
        setData(parseCsv(text, detectDelimiter(text), MAX_ROWS));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, readRange, size]);

  React.useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    let raf: number | null = null;
    const sync = () => {
      raf = null;
      const next = { scrollTop: el.scrollTop, height: el.clientHeight };
      setViewport((prev) =>
        prev.scrollTop === next.scrollTop && prev.height === next.height ? prev : next,
      );
    };
    const schedule = () => {
      if (raf !== null) return;
      raf = window.requestAnimationFrame(sync);
    };
    sync();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", schedule);
      ro?.disconnect();
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, [data]);

  if (error) {
    return (
      <div className="fileViewerCenter">
        <div className="fileViewerTitle">Could not render table</div>
        <div className="fileViewerMuted" title={error}>
          {error}
        </div>
        <button type="button" className="btnSmall" onClick={onOpenBytes}>
          Open bytes
        </button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="fileViewerCenter">
        <div className="fileViewerTitle">Loading…</div>
      </div>
    );
  }

  const [header, ...body] = data.rows;
  const visibleCount = viewport.height > 0 ? Math.ceil(viewport.height / ROW_HEIGHT) : 36;
  const startRow = Math.min(body.length, Math.max(0, Math.floor(viewport.scrollTop / ROW_HEIGHT) - ROW_OVERSCAN));
  const endRow = Math.min(body.length, startRow + visibleCount + ROW_OVERSCAN * 2);
  const topSpacerHeight = startRow * ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, (body.length - endRow) * ROW_HEIGHT);
  const colSpan = Math.max(1, (header?.length ?? data.columnCount) + 1);

  return (
    <div className="csvTableViewer">
      <div className="fileViewerToolbar">
        <span>
          {data.rows.length} rows{data.truncated ? ` (first ${MAX_ROWS})` : ""}
          {data.truncatedColumns ? ` · first ${MAX_COLUMNS} cols` : ""}
        </span>
        <span className="pdfViewerSpacer" />
        <button type="button" className="btnSmall" onClick={onOpenBytes}>
          Open bytes
        </button>
      </div>
      <div className="csvTableBody" ref={bodyRef}>
        <table className="csvTable">
          {header ? (
            <thead>
              <tr>
                <th className="csvRowNum" />
                {header.map((cell, i) => (
                  <th key={i}>{cell}</th>
                ))}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {topSpacerHeight > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={colSpan} style={{ height: topSpacerHeight, padding: 0, border: 0 }} />
              </tr>
            ) : null}
            {body.slice(startRow, endRow).map((r, offset) => {
              const ri = startRow + offset;
              return (
                <tr key={ri} style={{ height: ROW_HEIGHT }}>
                  <td className="csvRowNum">{ri + 1}</td>
                  {r.map((cell, ci) => (
                    <td key={ci}>{cell}</td>
                  ))}
                </tr>
              );
            })}
            {bottomSpacerHeight > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={colSpan} style={{ height: bottomSpacerHeight, padding: 0, border: 0 }} />
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

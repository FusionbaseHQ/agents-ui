import { tokenize, type Reply, type Request, type Tokens } from "./codeTokens";

// An earlier string, interpolation or comment can change class anywhere.
// Compare the result of a complete parse, including nested grammar tokens.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false;
    return true;
  }
  if (!("type" in a && "content" in a && "type" in b && "content" in b)) return false;
  return a.type === b.type && same("alias" in a && a.alias, "alias" in b && b.alias)
    && same(a.content, b.content);
}

let previous: Tokens = [];
self.onmessage = ({ data }: MessageEvent<Request>) => {
  const tokens = tokenize(data);
  let keep = data.id === 1 ? tokens.length : 0;
  while (keep < previous.length && keep < tokens.length && same(previous[keep], tokens[keep])) keep++;
  previous = tokens;
  // A string avoids a large structured clone when a token early in the
  // block changes. The common case transfers just the new line's tokens.
  const reply: Reply = { id: data.id, keep, tail: JSON.stringify(tokens.slice(keep)) };
  self.postMessage(reply);
};

import React from "react";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Highlight, themes, type RenderProps, type Token } from "prism-react-renderer";
import type { Highlighted } from "./codeTokens";

type Props = {
  content: string;
  highlight?: Highlighted;
  onTaskChange?: (content: string) => void;
};

class MarkdownErrorBoundary extends React.Component<
  { children: React.ReactNode; fallback: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidUpdate(prevProps: { children: React.ReactNode; fallback: string }) {
    if (this.state.error && prevProps.fallback !== this.props.fallback) {
      this.setState({ error: null });
    }
  }
  render() {
    if (this.state.error) {
      return <div className="agentMessageContent" style={{ whiteSpace: "pre-wrap" }}>{this.props.fallback}</div>;
    }
    return this.props.children;
  }
}

// A streaming fence can change earlier tokens (for example by closing a
// multiline comment). Let Prism tokenize the full block, then only reconcile
// rows whose text or token classes actually changed. Its two style callbacks
// are regenerated on every pass for the same fixed theme and language.
type LineProps = Pick<RenderProps, "getLineProps" | "getTokenProps"> & { lang: string; line: Token[] };

function sameLine(a: LineProps, b: LineProps) {
  if (a.lang !== b.lang || a.line.length !== b.line.length) return false;
  for (let i = 0; i < a.line.length; i++) {
    const x = a.line[i], y = b.line[i];
    if (x.content !== y.content || x.empty !== y.empty || x.types.length !== y.types.length) return false;
    for (let j = 0; j < x.types.length; j++) if (x.types[j] !== y.types[j]) return false;
  }
  return true;
}

const HighlightedLine = React.memo(function HighlightedLine({ line, getLineProps, getTokenProps }: LineProps) {
  return (
    <div {...getLineProps({ line })}>
      {line.map((token, j) => <span key={j} {...getTokenProps({ token })} />)}
    </div>
  );
}, sameLine);

const SyntaxHint = React.createContext<Highlighted | undefined>(undefined);

function FencedCode({ className, children }: { className?: string; children: string }) {
  const match = /language-(\w+)/.exec(className ?? "");
  const lang = match ? match[1] : "";
  const code = children.replace(/\n$/, "");
  const hint = React.useContext(SyntaxHint);
  const prism = hint && hint.language === lang.toLowerCase() && hint.code === code ? hint.prism : undefined;
  return <CodeBlock lang={lang} code={code} prism={prism} />;
}

const CodeBlock = React.memo(function CodeBlock({ lang, code, prism }: {
  lang: string; code: string; prism?: Highlighted["prism"];
}) {
  if (!lang) {
    return (
      <div className="agentCodeBlock">
        <pre className="agentCodeBlockPre">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className="agentCodeBlock">
      <div className="agentCodeBlockHeader">{lang}</div>
      <Highlight theme={themes.vsDark} code={code} language={lang} prism={prism}>
        {({ style, tokens, getLineProps, getTokenProps }) => (
          <pre className="agentCodeBlockPre" style={{ ...style, background: "transparent", margin: 0 }}>
            {tokens.map((line, i) => (
              <HighlightedLine key={i} lang={lang} line={line}
                getLineProps={getLineProps} getTokenProps={getTokenProps} />
            ))}
          </pre>
        )}
      </Highlight>
    </div>
  );
});

const AGENT_REMARK_PLUGINS = [remarkGfm];

const AGENT_MARKDOWN_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>["components"] = {
  code({ className, children }) {
    const isBlock = className?.startsWith("language-") ||
      (typeof children === "string" && children.includes("\n"));
    if (isBlock) {
      return <FencedCode className={className}>{String(children)}</FencedCode>;
    }
    return <code className="agentInlineCode">{children}</code>;
  },
  pre({ children }) {
    return <>{children}</>;
  },
  a({ href, children }) {
    return (
      <a className="agentLink" href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="agentTableWrap">
        <table className="agentTable">{children}</table>
      </div>
    );
  },
};

type Element = NonNullable<ExtraProps["node"]>;
type Block = { children?: React.ReactNode };
type Prefix = { source: string; end: number; blocks: Block[] };
const fragments = new WeakMap<Element, Block>();

// Keep the rendered siblings (including highlighted code) in the same
// React tree. The section is a parser placeholder, never a DOM wrapper.
function Section({ node, ...props }: ExtraProps & React.ComponentPropsWithoutRef<"section">) {
  const block = node && fragments.get(node);
  React.useLayoutEffect(() => {
    if (block) block.children ??= props.children;
  }, [block, props.children]);
  return block ? <>{block.children ?? props.children}</> : <section {...props} />;
}

const REPLY_COMPONENTS = { ...AGENT_MARKDOWN_COMPONENTS, section: Section };

function placeholder(block: Block, children: Element["children"] = []): Element {
  const node: Element = { type: "element", tagName: "section", properties: {}, children };
  fragments.set(node, block);
  return node;
}

function ReplyMarkdown({ content }: { content: string }) {
  const cache = React.useRef<Prefix | null>(null);
  // Definitions and footnotes can change links and numbering anywhere.
  // Replacements (including the provider's final reconciliation) must
  // also be rendered as a complete document.
  const independent = !content.includes("]:") && !content.includes("[^") && !content.includes("\uFEFF");
  const previous = independent && cache.current && content.startsWith(cache.current.source) ? cache.current : null;
  const offset = previous?.end ?? 0;
  const source = content.slice(offset);
  const blocks = previous?.blocks ?? [];
  const next = { source: content, end: offset, blocks };
  React.useLayoutEffect(() => { cache.current = next; });

  function retain() {
    return (root: { children: Element["children"] }) => {
      const placeholders = blocks.map(block => placeholder(block));
      // Only cut at actual top-level block boundaries reported by GFM,
      // with a blank line and a complete following line. A blank line
      // inside a list, table, quote or fenced block isn't a boundary.
      if (independent && source.length > 2048) {
        for (let i = root.children.length - 1; i > 0; i--) {
          const node = root.children[i];
          const start = node.position?.start;
          if (node.type !== "element" || start?.column !== 1 || start.offset == null) continue;
          const cut = start.offset;
          if (cut < 2048) break;
          if (source.slice(cut - 2, cut) !== "\n\n" || source.indexOf("\n", cut) < 0) continue;
          const block: Block = {};
          placeholders.push(placeholder(block, root.children.splice(0, i)));
          next.end = offset + cut;
          next.blocks = [...blocks, block];
          break;
        }
      }
      root.children.unshift(...placeholders);
    };
  }
  return <ReactMarkdown remarkPlugins={AGENT_REMARK_PLUGINS} rehypePlugins={[retain]}
    components={REPLY_COMPONENTS}>{source}</ReactMarkdown>;
}

export const AgentMarkdown = React.memo(function AgentMarkdown({ content, highlight, onTaskChange }: Props) {
  const components: typeof AGENT_MARKDOWN_COMPONENTS = !onTaskChange ? AGENT_MARKDOWN_COMPONENTS : {
    ...AGENT_MARKDOWN_COMPONENTS,
    li({ node, children, className }) {
      const start = node?.position?.start.offset;
      const task = start == null ? null : /^(?:[-*+]|\d+[.)])\s+\[([ xX])\]/.exec(content.slice(start));
      if (!task || start == null) return <li className={className}>{children}</li>;
      const index = start + task[0].length - 2;
      return <li className={className}>{React.Children.map(children, (child) =>
        React.isValidElement(child) && child.type === "input" ?
          <input type="checkbox" aria-label="Toggle task" checked={task[1] !== " "}
            onChange={(event) => onTaskChange(content.slice(0, index) + (event.target.checked ? "x" : " ") + content.slice(index + 1))} />
          : child)}</li>;
    },
  };
  return (
    <MarkdownErrorBoundary fallback={content}>
      <div className="agentMessageContent-md">
        {onTaskChange ? <ReactMarkdown
          remarkPlugins={AGENT_REMARK_PLUGINS}
          components={components}
        >
          {content}
        </ReactMarkdown> : (
          <SyntaxHint.Provider value={highlight}>
            <ReplyMarkdown content={content} />
          </SyntaxHint.Provider>
        )}
      </div>
    </MarkdownErrorBoundary>
  );
});

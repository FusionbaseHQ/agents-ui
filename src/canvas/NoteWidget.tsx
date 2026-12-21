import React, { useRef, useState } from "react";
import { Icon } from "../components/Icon";
import type { WidgetProps } from "./CanvasWidgets";

const Markdown = React.lazy(() => import("../agent/AgentMarkdown").then((m) => ({ default: m.AgentMarkdown })));

export function NoteWidget({ binding, patch, terminal }: WidgetProps) {
  const text = binding.item.content ?? "";
  const editor = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState(false);
  function send() {
    const field = editor.current;
    const selection = window.getSelection();
    const snippet = field ? text.slice(field.selectionStart, field.selectionEnd)
      : selection && preview.current?.contains(selection.anchorNode) && preview.current.contains(selection.focusNode)
        ? selection.toString() : "";
    terminal?.paste((snippet || text).trimEnd());
  }
  return <>
    <div className="canvasToolRow">
      <div className="segmentedControl">
        <button className={`segmentedBtn${!rendered ? " segmentedBtnActive" : ""}`}
          aria-pressed={!rendered} onClick={() => setRendered(false)}>Write</button>
        <button className={`segmentedBtn${rendered ? " segmentedBtnActive" : ""}`}
          aria-pressed={rendered} onClick={() => setRendered(true)}>Preview</button>
      </div>
      <button type="button" className="btnSmall canvasSend" disabled={!terminal || !text.trim()}
        title={terminal ? `Paste selection or whole note into ${terminal.name}` : "Link this note to a terminal first"}
        onMouseDown={(e) => e.preventDefault()} onClick={send}><Icon name="terminal" size={14} />
        <span>{terminal ? `Send to ${terminal.name}` : "Link a terminal"}</span></button>
    </div>
    {rendered ? <div ref={preview} className="canvasMarkdown">
      <React.Suspense fallback="Loading preview…">
        <Markdown content={text} onTaskChange={(content) => patch({ content })} />
      </React.Suspense>
    </div> : <textarea className="canvasNote" spellCheck={false} ref={editor} aria-label="Markdown note"
      placeholder={"# Scratchpad\n\n- [ ] Next step\n\nPaste a snippet or draft a prompt…"}
      value={text} onChange={(e) => patch({ content: e.target.value })} />}
  </>;
}

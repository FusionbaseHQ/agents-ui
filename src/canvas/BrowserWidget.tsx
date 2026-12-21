import React, { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { previewUrl } from "./widgetRegistry";
import type { WidgetProps } from "./CanvasWidgets";

export function BrowserWidget({ binding, patch, openBrowserTab }: WidgetProps) {
  const { url, viewport = "fluid", autoReload } = binding.item;
  const [input, setInput] = useState(url ?? "");
  const [invalid, setInvalid] = useState(false);
  const [revision, reload] = React.useReducer((n) => n + 1, 0);
  const [failed, setFailed] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const [history, setHistory] = useState({ entries: url ? [url] : [], index: 0 });
  // Cross-origin frame history is private. Keep our own stack for addresses
  // entered here and links handed off by a terminal.
  useEffect(() => {
    setInput(url ?? "");
    setInvalid(false);
    if (!url) return;
    setHistory((h) => {
      if (h.entries[h.index] === url) return h;
      const entries = [...h.entries.slice(0, h.index + 1), url].slice(-100);
      return { entries, index: entries.length - 1 };
    });
  }, [url]);
  const focus = useRef(binding.focus);
  focus.current = binding.focus;
  useEffect(() => {
    let timer = 0;
    function onBlur() {
      timer = window.setTimeout(() => {
        if (frame.current && document.activeElement === frame.current) focus.current();
      }, 0);
    }
    window.addEventListener("blur", onBlur);
    return () => { clearTimeout(timer); window.removeEventListener("blur", onBlur); };
  }, []);
  useEffect(() => {
    if (!url || !binding.shown || !autoReload) return;
    const interval = window.setInterval(() => { if (!document.hidden) reload(); }, 5000);
    return () => clearInterval(interval);
  }, [url, binding.shown, autoReload]);
  useEffect(() => {
    setFailed(false);
    const blocked = (e: SecurityPolicyViolationEvent) => {
      if (url && e.effectiveDirective === "frame-src" && (e.blockedURI === url || e.blockedURI === new URL(url).origin)) setFailed(true);
    };
    document.addEventListener("securitypolicyviolation", blocked);
    return () => document.removeEventListener("securitypolicyviolation", blocked);
  }, [url, revision]);
  function go(index: number) {
    setHistory({ ...history, index });
    patch({ url: history.entries[index] });
  }
  function submit(e: React.FormEvent) {
    e.preventDefault();
    const next = previewUrl(input);
    setInvalid(!next);
    if (!next) return;
    setInput(next);
    if (url === next) reload();
    else patch({ url: next });
  }
  return <>
    <form className="canvasToolRow" onSubmit={submit}>
      <button className="iconBtn" type="button" disabled={!history.index} title="Back"
        onClick={() => go(history.index - 1)}><Icon name="chevron-left" /></button>
      <button className="iconBtn" type="button" disabled={history.index + 1 >= history.entries.length} title="Forward"
        onClick={() => go(history.index + 1)}><Icon name="chevron-right" /></button>
      <button className="iconBtn" type="button" disabled={!url} title="Reload" onClick={reload}><Icon name="refresh" /></button>
      <input className="input" type="text" aria-label="Browser address" placeholder="http://localhost:3000"
        autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={invalid} value={input}
        onFocus={(event) => event.target.select()} onChange={(e) => { setInput(e.target.value); setInvalid(false); }} />
      <button type="submit" className="btnSmall">Go</button>
      <button type="button" className="iconBtn" title="Open externally" disabled={!url}
        onClick={() => url && openBrowserTab?.(url, "external")}><Icon name="globe" /></button>
    </form>
    {invalid && <div role="alert" className="canvasWidgetHint">Enter an HTTP or HTTPS address without credentials.</div>}
    <div className="canvasBrowserPage">
      {url ? <iframe key={revision} ref={frame} title="Dev preview" src={url} referrerPolicy="no-referrer"
        data-viewport={viewport}
        sandbox={new URL(url).origin === location.origin ? "allow-forms allow-scripts" : "allow-forms allow-scripts allow-same-origin"}
        onError={() => setFailed(true)} /> :
        <div className="canvasBrowserStart">
          <Icon name="globe" size={30} />
          <strong>Preview a dev server</strong>
          <span>Enter an address or Cmd/Ctrl-click a local URL in a linked terminal.</span>
        </div>}
    </div>
    <div className="canvasToolRow canvasBrowserFooter">
      <div className="segmentedControl" role="group" aria-label="Preview width">
        {(["fluid", "desktop", "mobile"] as const).map((mode) => (
          <button key={mode} className={`segmentedBtn${viewport === mode ? " segmentedBtnActive" : ""}`}
            aria-pressed={viewport === mode} onClick={() => patch({ viewport: mode })}
            title={mode === "fluid" ? "Use window width" : mode === "desktop" ? "Desktop · 1280px" : "Mobile · 390px"}>
            {mode === "fluid" ? "Fit" : mode === "desktop" ? "Desktop" : "Mobile"}
          </button>
        ))}
      </div>
      <button className={`btnSmall${autoReload ? " iconBtnActive" : ""}`} aria-pressed={!!autoReload}
        title="Auto-reload every 5 seconds" onClick={() => patch({ autoReload: !autoReload })}>Auto 5s</button>
      {url && <button className="canvasFrameFallback" title="Sites may block embedded previews. Open in the app browser."
        onClick={() => openBrowserTab?.(url, "internal")}><span>{failed ? "Preview blocked" : "Blank preview?"} </span>Open in tab ↗</button>}
    </div>
  </>;
}

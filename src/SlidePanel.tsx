import React, { useLayoutEffect, useRef } from "react";
import { trackDivider } from "./utils/dividerDrag";

type SlidePanelProps = {
  isOpen: boolean;
  onClose: () => void;
  activeTab: "prompts" | "recordings" | "assets" | "timeline";
  onTabChange: (tab: "prompts" | "recordings" | "assets" | "timeline") => void;
  width: number;
  onWidthChange: (width: number) => void;
  children: React.ReactNode;
};

const MIN_WIDTH = 320;
const MAX_WIDTH = 500;

export function SlidePanel({
  isOpen,
  onClose,
  activeTab,
  onTabChange,
  width,
  onWidthChange,
  children,
}: SlidePanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const stopResize = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stopResize.current?.(), [isOpen]);

  function beginResize(event: React.PointerEvent<HTMLDivElement>) {
    const panel = panelRef.current;
    if (!panel || event.button !== 0 || !event.isPrimary) return;
    stopResize.current?.();
    let next = width;
    panel.classList.add("slidePanelResizing");
    stopResize.current = trackDivider(event, "x", delta => {
      const clamped = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width - delta)));
      if (next === clamped) return;
      next = clamped;
      panel.style.width = next + "px";
    }, commit => {
      stopResize.current = null;
      panel.classList.remove("slidePanelResizing");
      if (commit && next !== width) onWidthChange(next);
      else panel.style.width = width + "px";
    });
  }

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      className="slidePanel"
      style={{ width }}
    >
      <div className="slidePanelResize" onPointerDown={beginResize} />
      <div className="slidePanelHeader">
        <div className="slidePanelTabs">
          <button
            className={`slidePanelTab ${activeTab === "prompts" ? "slidePanelTabActive" : ""}`}
            onClick={() => onTabChange("prompts")}
          >
            Prompts
          </button>
          <button
            className={`slidePanelTab ${activeTab === "recordings" ? "slidePanelTabActive" : ""}`}
            onClick={() => onTabChange("recordings")}
          >
            Recordings
          </button>
          <button
            className={`slidePanelTab ${activeTab === "assets" ? "slidePanelTabActive" : ""}`}
            onClick={() => onTabChange("assets")}
          >
            Assets
          </button>
          <button
            className={`slidePanelTab ${activeTab === "timeline" ? "slidePanelTabActive" : ""}`}
            onClick={() => onTabChange("timeline")}
          >
            Timeline
          </button>
        </div>
        <button className="slidePanelClose" onClick={onClose} title="Close panel">
          ×
        </button>
      </div>
      <div className="slidePanelContent">{children}</div>
    </div>
  );
}

import React, { useState, useRef, useCallback, useEffect } from "react";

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
  const [isResizing, setIsResizing] = useState(false);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);
  }, []);

  const widthRef = useRef(width);
  widthRef.current = width;
  const onWidthChangeRef = useRef(onWidthChange);
  onWidthChangeRef.current = onWidthChange;

  useEffect(() => {
    if (!isResizing) return;

    const panel = panelRef.current;
    // Measure rightEdge once at drag start to avoid forcing layout reflow on
    // every mousemove pixel, and mutate the element width directly so App does
    // not re-render at 60-120Hz while dragging.
    const rightEdge = panel?.getBoundingClientRect().right ?? window.innerWidth;
    let latestWidth = widthRef.current;

    const handleMouseMove = (e: MouseEvent) => {
      const newWidth = rightEdge - e.clientX;
      const clampedWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, newWidth));
      if (clampedWidth === latestWidth) return;
      latestWidth = clampedWidth;
      if (panelRef.current) {
        panelRef.current.style.width = `${clampedWidth}px`;
      }
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      if (latestWidth !== widthRef.current) {
        onWidthChangeRef.current(latestWidth);
      }
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing]);

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      className={`slidePanel ${isResizing ? "slidePanelResizing" : ""}`}
      style={{ width }}
    >
      <div className="slidePanelResize" onMouseDown={handleMouseDown} />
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

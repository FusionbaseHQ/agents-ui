import React, { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "../Icon";
import { Modal } from "../../ui";

export type NewSessionFlowItem = {
  id: string;
  title: string;
  subtitle?: string;
  iconSrc?: string | null;
  icon?: IconName;
  /** Short mono chip rendered instead of an image (e.g. shell family). */
  glyph?: string;
  group: "start" | "temporary" | "agents" | "more";
  onPick: () => void;
};

type NewSessionFlowProps = {
  projectTitle: string | null;
  items: NewSessionFlowItem[];
  onClose: () => void;
};

const GROUP_LABELS: Record<NewSessionFlowItem["group"], string> = {
  start: "Start",
  temporary: "Temporary terminals",
  agents: "Agents",
  more: "More",
};

/**
 * The one "new session" entry point (⌘T): terminal with the default shell,
 * per-shell terminal, agent quick-starts, SSH, and custom command — the same
 * actions previously split across four separate flows. Keyboard-first, same
 * list interaction as the shell picker.
 */
export function NewSessionFlow({ projectTitle, items, onClose }: NewSessionFlowProps) {
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const [page, setPage] = useState<"agents" | "more" | null>(null);
  const flat = useMemo(() => {
    if (page) return items.filter((item) => item.group === page);
    const rows = items.filter((item) => item.group === "start" || item.group === "temporary");
    for (const group of ["agents", "more"] as const) {
      const children = items.filter((item) => item.group === group);
      if (!children.length) continue;
      rows.push({
        id: group,
        title: GROUP_LABELS[group],
        icon: group === "agents" ? "code" : "terminal",
        group,
        subtitle: group === "agents"
          ? children.map((item) => item.title).join(", ")
          : children.length === 1 ? children[0].title : "Shell, worktree, SSH, custom command",
        onPick: () => { setSelected(0); setPage(group); },
      });
    }
    return rows;
  }, [items, page]);

  const goBack = () => {
    setSelected(items.filter((item) => item.group === "start" || item.group === "temporary").length +
      (page === "more" && items.some((item) => item.group === "agents") ? 1 : 0));
    setPage(null);
    listRef.current?.focus();
  };

  useEffect(() => {
    const t = window.setTimeout(() => listRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, []);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${selected}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selected, page]);

  const confirm = (idx = selected) => {
    const item = flat[idx];
    if (!item) return;
    if (page || item.group === "start" || item.group === "temporary") onClose();
    item.onPick();
  };

  const move = (delta: number) =>
    setSelected((prev) => (flat.length ? (prev + delta + flat.length) % flat.length : 0));

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (page && (e.key === "ArrowLeft" || e.key === "Escape")) {
      e.preventDefault();
      e.stopPropagation();
      goBack();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      confirm();
    }
  };

  return (
    <Modal className="newSessionFlow" title={<>
      {page && <button className="newSessionBack" type="button" aria-label="Back" onClick={goBack}><Icon name="chevron-left" /></button>}
      {page ? GROUP_LABELS[page] : "New session"}
      {projectTitle && <span> / {projectTitle}</span>}
      <button type="button" className="newSessionBack" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
    </>} onClose={onClose}>
      <div
        className="shellList"
        role="listbox"
        aria-label="New session options"
        aria-activedescendant={`new-session-${selected}`}
        tabIndex={0}
        ref={listRef}
        onKeyDown={onKeyDown}
      >
        {flat.map((item, i) => {
          const submenu = !page && (item.group === "more" || item.group === "agents");
          return (
            <React.Fragment key={item.id}>
              {item.group === "temporary" && flat[i - 1]?.group !== "temporary" && (
                <div className="newSessionHeading">
                  <Icon name="temporary" size={14} /> Temporary terminals
                  <span>Until closed or the app quits</span>
                </div>
              )}
              {submenu && flat[i - 1]?.group === "temporary" && <div className="newSessionRule" />}
              <div
                role="option"
                id={`new-session-${i}`}
                data-idx={i}
                aria-selected={i === selected}
                className={`shellOption${i === selected ? " active" : ""}${submenu ? " newSessionSubmenu" : ""}`}
                title={item.subtitle}
                onMouseMove={() => setSelected(i)}
                onClick={() => confirm(i)}
              >
                <span className="shellOptionIcon">
                  {item.icon ? <Icon name={item.icon} className={item.icon === "server" ? "wsSessionIconSsh" : undefined} /> :
                    item.iconSrc ? <img className="agentIcon" src={item.iconSrc} alt="" aria-hidden="true" /> : item.glyph ?? "❯"}
                </span>
                <span className="shellOptionMain">
                  <span className="shellOptionName">{item.title}</span>
                  {item.subtitle && <span className="shellOptionPath">{item.subtitle}</span>}
                </span>
                {submenu ? <Icon name="chevron-right" size={12} /> : <span className="shellOptionCheck" aria-hidden="true">↵</span>}
              </div>
            </React.Fragment>
          );
        })}
      </div>
      <div className="newSessionKeys"><span>↑ ↓ &nbsp;Choose</span><span>↵ &nbsp;Open</span><span>Esc &nbsp;{page ? "Back" : "Cancel"}</span></div>
    </Modal>
  );
}

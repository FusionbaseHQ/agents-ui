// On WebKit a :focus-within rule can invalidate the descendants of every
// ancestor of the old and new xterm textarea. The work then grows with the
// length of an unrelated transcript, even if the transcript is display:none.
// Track just the controls that actually reveal actions on keyboard focus.
const GROUPS = [
  ".projectItem", ".sessionItem", ".panelCard", ".wsSearch", ".timelineRow",
  ".attentionPopoverRow", ".wsSessionItem", ".workbench-hover-container", ".hover-row-with-copy",
].join(",");
const MARK = "data-workspace-focus";

export function trackWorkspaceFocus() {
  const marked: Element[] = [];
  const clear = () => {
    removals.disconnect();
    for (const el of marked) el.removeAttribute(MARK);
    marked.length = 0;
  };
  const show = (target: EventTarget | null) => {
    if (marked.length) clear();
    let group = target instanceof Element ? target.closest(GROUPS) : null;
    while (group) {
      group.setAttribute(MARK, "");
      marked.push(group);
      group = group.parentElement?.closest(GROUPS) ?? null;
    }
    const outer = marked[marked.length - 1];
    if (outer) removals.observe(outer, { childList: true, subtree: true });
  };
  // Removing the focused button without moving focus can omit focusout.
  // Observe only the small group while its controls hold focus.
  const removals = new MutationObserver(() => {
    if (marked.some(el => !el.contains(document.activeElement))) show(document.activeElement);
  });
  const focus = (e: FocusEvent) => show(e.target);
  const resume = () => show(document.activeElement);
  document.addEventListener("focusin", focus, true);
  document.addEventListener("focusout", clear, true);
  window.addEventListener("blur", clear);
  window.addEventListener("focus", resume);
  resume();
  return () => {
    document.removeEventListener("focusin", focus, true);
    document.removeEventListener("focusout", clear, true);
    window.removeEventListener("blur", clear);
    window.removeEventListener("focus", resume);
    clear();
  };
}

// Monaco ships the same selector in its hover controls. Constrain the
// adjustment to those bundled rules when the editor module loads. Leave
// cross-origin, read-only and unrecognized rules on their native behavior.
export function scopeEditorFocusStyles() {
  if (typeof document === "undefined" || navigator.vendor !== "Apple Computer, Inc.") return;
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (!(rule instanceof CSSStyleRule)) continue;
        const selector = rule.selectorText;
        if (selector.includes(":focus-within") &&
            (selector.includes(".workbench-hover-container") || selector.includes(".hover-row-with-copy"))) {
          rule.selectorText = selector.replaceAll(":focus-within", "[" + MARK + "]");
        }
      }
    } catch { /* Optional optimization. */ }
  }
}

// Resizing a long conversation can rewrap hundreds of Markdown replies per
// frame. During the gesture let the browser defer only offscreen replies.
// Give it their actual heights, then restore full layout on release.
export function holdTranscript(panel: Element | null, changingWidth: boolean) {
  const list = panel?.querySelector<HTMLElement>(".agentMessages");
  if (!list) return;
  const viewport = list.getBoundingClientRect();
  const follow = list.scrollHeight - list.scrollTop - list.clientHeight <= 48;
  const deferred: [HTMLElement, number][] = [];
  let anchor: HTMLElement | undefined;
  let offset = 0;
  if (changingWidth) {
    for (const message of list.querySelectorAll<HTMLElement>(".agentMessage")) {
      const rect = message.getBoundingClientRect();
      if (!follow && !anchor && rect.bottom >= viewport.top) {
        anchor = message;
        offset = rect.top - viewport.top;
      }
      if ((rect.bottom < viewport.top || rect.top > viewport.bottom) &&
          message.classList.contains("agentMessage-assistant")) {
        deferred.push([message, rect.height]);
      }
    }
    for (const [message, height] of deferred) {
      message.style.setProperty("contain-intrinsic-block-size", height + "px");
      message.style.setProperty("content-visibility", "auto");
    }
  }

  // Preserve the message being read as its neighbors change height. If
  // already following the reply, keep its last line above the composer.
  function align() {
    if (!list?.isConnected) return;
    if (follow) list.scrollTop = list.scrollHeight;
    else if (anchor?.isConnected) {
      const delta = anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - offset;
      if (Math.abs(delta) >= 1) list.scrollTop += delta;
    }
  }

  const observer = new ResizeObserver(align);
  observer.observe(list);
  return () => {
    observer.disconnect();
    for (const [message] of deferred) {
      message.style.removeProperty("content-visibility");
      message.style.removeProperty("contain-intrinsic-block-size");
    }
    align();
  };
}

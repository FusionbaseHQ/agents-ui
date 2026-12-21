import { Channel, invoke } from "@tauri-apps/api/core";

type Page = { paths: string[]; done: boolean; capped: boolean; skipped: boolean; error?: string | null };

// Rust owns traversal and cancellation. The final page travels on the same
// ordered channel as progress, including when a large reply is still in IPC.
export function scanWorkspaceFiles(
  root: string, target: string | null, query: string | null, receive: (page: Page) => void,
) {
  let stopped = false;
  let id: number | undefined;
  const cancel = (request: number) => {
    void invoke("cancel_workspace_scan", { id: request }).catch(() => {});
  };
  const channel = new Channel<Page>(page => {
    if (stopped) return;
    if (page.done) stopped = true;
    receive(page);
  });
  let cancelled = false;
  void invoke<number>("scan_workspace_files", { root, target, query, channel }).then(request => {
    id = request;
    if (cancelled) cancel(request);
  }, error => {
    if (stopped) return;
    stopped = true;
    receive({ paths: [], done: true, capped: false, skipped: false, error: String(error) });
  });
  return () => {
    if (stopped) return;
    cancelled = stopped = true;
    if (id !== undefined) cancel(id);
  };
}

import type { IconName } from "../components/Icon";
import type { CanvasItem } from "./projectCanvas";
import type { ExplorerFileMode } from "../utils/workspaceFiles";

export type WidgetSettings = {
  rootPath?: string;
  sshTarget?: string;
  selectedPath?: string;
  filePath?: string;
  fileMode?: ExplorerFileMode;
  url?: string;
  viewport?: "fluid" | "desktop" | "mobile";
  autoReload?: boolean;
  content?: string;
};

// Session widgets have long-lived hosts in TerminalPane. Canvas-owned widgets
// get one instance per view and are mounted by CanvasWidgets.
type Descriptor = {
  label: string;
  icon: IconName;
  width: number;
  height: number;
  session: boolean;
  title?: (item: CanvasItem) => string;
  parse?: (row: Record<string, unknown>) => WidgetSettings;
};

export function previewUrl(input: string): string | undefined {
  const value = input.trim();
  try {
    const url = new URL(/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:|\/|$)/i.test(value) ? "http://" + value : value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    return url.href;
  } catch { return; }
}

export const widgets = {
  terminal: { label: "New terminal", icon: "terminal", width: 740, height: 460, session: true },
  "vnc-display": { label: "Connect VNC", icon: "monitor", width: 800, height: 496, session: true },
  "file-tree": {
    label: "File Tree", icon: "folder", width: 380, height: 530, session: false,
    title: (item) => item.rootPath?.split("/").filter(Boolean).pop() || "Files",
    parse: (row) => ({
      rootPath: typeof row.rootPath === "string" ? row.rootPath : "",
      sshTarget: typeof row.sshTarget === "string" ? row.sshTarget : undefined,
      selectedPath: typeof row.selectedPath === "string" ? row.selectedPath : undefined,
    }),
  },
  file: {
    label: "Open File…", icon: "file", width: 720, height: 520, session: false,
    title: (item) => item.filePath?.split("/").pop() || "File",
    parse: (row) => ({
      rootPath: typeof row.rootPath === "string" ? row.rootPath : "",
      sshTarget: typeof row.sshTarget === "string" ? row.sshTarget : undefined,
      filePath: typeof row.filePath === "string" ? row.filePath : "",
      fileMode: row.fileMode === "text" || row.fileMode === "image" || row.fileMode === "bytes" ||
        row.fileMode === "model" || row.fileMode === "media" ? row.fileMode : "auto",
    }),
  },
  browser: {
    label: "Browser", icon: "globe", width: 832, height: 560, session: false,
    title: (item) => previewUrl(item.url ?? "") ? new URL(item.url!).host : "Browser",
    parse: (row) => ({
      url: typeof row.url === "string" ? previewUrl(row.url) : undefined,
      viewport: row.viewport === "mobile" || row.viewport === "desktop" ? row.viewport : "fluid",
      autoReload: row.autoReload === true,
    }),
  },
  note: {
    label: "Markdown Note", icon: "file", width: 440, height: 336, session: false,
    title: (item) => item.content?.split("\n", 1)[0].replace(/^#+\s*/, "").trim().slice(0, 60) || "Markdown Note",
    parse: (row) => ({ content: typeof row.content === "string" ? row.content : "" }),
  },
} as const satisfies Record<string, Descriptor>;

export type WidgetType = keyof typeof widgets;
export type PanelType = { [K in WidgetType]: typeof widgets[K]["session"] extends false ? K : never }[WidgetType];
export const widgetTypes = Object.keys(widgets) as WidgetType[];
export function isWidgetType(value: unknown): value is WidgetType {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(widgets, value);
}
export function isPanel(item: CanvasItem): item is CanvasItem & { type: PanelType } {
  return !widgets[item.type].session;
}

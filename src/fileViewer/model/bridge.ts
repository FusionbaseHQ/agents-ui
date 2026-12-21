import type { CodeEditorPanelHandle } from "../../components/CodeEditorPanel";
import { isWithinLocalFolder } from "../../utils/workspaceFiles";
import { captureModelFile } from "./sheet";
import { checkSheetRequest } from "./sheetPlan";
import { modelPath, type SheetRequest } from "./types";

let capturing = false;

export async function renderModelSheet(request: SheetRequest, root: string, target: string | null,
                                       editors: CodeEditorPanelHandle[]) {
  checkSheetRequest(request);
  if (capturing) throw new Error("A model sheet is already rendering. Retry when it finishes.");
  if (target === "") throw new Error("The SSH workspace is still connecting.");
  const path = request.path && !request.path.startsWith("/")
    ? root.replace(/\/+$/, "") + "/" + request.path.replace(/^\.\//, "")
    : request.path;
  if (request.tabId && path && request.tabId !== path)
    throw new Error("The model path and tabId refer to different files.");

  const tab = request.tabId ?? path;
  const live = editors.map(editor => editor.modelViewer()).find(view =>
    view && view.target === target && (!tab || view.path === tab));
  if (live) {
    capturing = true;
    try {
      return await live.sheet(request);
    } finally {
      capturing = false;
    }
  }

  const workspace = editors[0]?.workspaceSnapshot();
  const file = tab ?? workspace?.activeFilePath;
  if (!file || !modelPath(file)) throw new Error("Supply a model path or focus a 3D viewport first.");
  if (request.tabId && !workspace?.tabs.some(t => t.path === file))
    throw new Error("Model tab not found. Supply path to inspect an unopened model.");
  // A root of "/" can be the editor's fallback during initialization.
  // Never grant a path-only request access to the whole filesystem.
  if (!root || !root.replace(/\/+$/, "") || !isWithinLocalFolder(file, root))
    throw new Error("Open this model in the workspace or supply a path inside its current folder.");
  capturing = true;
  try {
    return await captureModelFile({ path: file, root, target }, request);
  } finally {
    capturing = false;
  }
}

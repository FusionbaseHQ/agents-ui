// Production desktop assets. Vite's normal public copy includes untracked
// Finder metadata, stale generated files and anything else left in public/.
import { copyFileSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// An ignored screenshot with the right extension is still private. List
// the shipped files explicitly so source archives and Git checkouts agree.
export const desktopAssets = {
  "agent-icons": ["antigravity-icon.png", "claude-code-icon.png", "gemini-logo.png", "openai-codex-icon.png"],
  "tab-icons": [
    "bot.png", "bug.png", "database.png", "git-branch.png", "key.png",
    "rocket-launch.png", "server-stack.png", "terminal.png", "workflow.png",
  ],
  fonts: ["JetBrainsMono-Bold.woff2", "JetBrainsMono-Medium.woff2", "JetBrainsMono-Regular.woff2"],
};

export function copyDesktopAssets(output, root = process.cwd()) {
  const publicDir = join(root, "public");
  if (!lstatSync(publicDir).isDirectory()) throw new Error("Expected a regular public directory");
  for (const [folder, names] of Object.entries(desktopAssets)) {
    const source = join(publicDir, folder);
    if (!lstatSync(source).isDirectory()) throw new Error("Expected an asset directory for " + folder);
    const target = join(output, folder);
    mkdirSync(target, { recursive: true });
    for (const name of names) {
      const file = join(source, name);
      if (!lstatSync(file).isFile()) throw new Error("Expected a regular desktop asset for " + name);
      copyFileSync(file, join(target, name));
    }
  }
  function copy(source, folder, pattern) {
    const target = join(output, folder);
    const entries = readdirSync(source, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith(".") && pattern.test(entry.name));
    if (!entries.length) throw new Error("Missing desktop assets in " + folder);
    mkdirSync(target, { recursive: true });
    for (const entry of entries) copyFileSync(join(source, entry.name), join(target, entry.name));
  }
  // Ship the files from the same package as the PDF worker, including
  // its license notices. A local development cache may be out of date.
  for (const folder of ["cmaps", "iccs", "standard_fonts", "wasm"]) {
    copy(join(root, "node_modules/pdfjs-dist", folder), "pdfjs/" + folder,
      /^(?:LICENSE(?:_\w+)?|[\w.-]+\.(?:bcmap|icc|pfb|ttf|wasm|js))$/);
  }
}

export async function buildFrontend(outDir) {
  const { build } = await import("vite");
  await build({
    envFile: false,
    mode: "production",
    build: { copyPublicDir: false, ...(outDir ? { outDir } : {}) },
    plugins: [{
      name: "desktop-assets",
      writeBundle({ dir }) {
        if (!dir) throw new Error("Missing desktop build output directory");
        copyDesktopAssets(dir);
      },
    }],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildFrontend();

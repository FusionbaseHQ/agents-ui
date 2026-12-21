// Inspect the binaries that will actually ship, including prebuilt sidecars.
// Avoid printing any private strings that the check finds.
import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopAssets } from "./build-frontend.mjs";

const architectures = new Map([
  ["aarch64", ["arm64"]], ["arm64", ["arm64"]],
  ["x86_64", ["x86_64"]], ["x64", ["x86_64"]],
  ["universal", ["arm64", "x86_64"]],
]);
const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const paths = new Set([
  root, homedir(), process.env.HOME, process.env.CARGO_HOME, process.env.RUSTUP_HOME,
  process.env.CARGO_TARGET_DIR && resolve(process.env.CARGO_TARGET_DIR),
  resolve(process.env.AGSH_DIR || join(root, "../agsh")),
].filter((path) => path && path !== "/"));

// Scan the packaged bytes. A Tauri frontendDist override can embed a path
// even when rustc remaps every source filename. Keep the matched text private.
export function containsBuildPath(contents, executable) {
  // Upstream nu and zellij contain GitHub's shared runner paths.
  const upstream = executable === "nu" || executable === "zellij";
  for (const path of paths) {
    if (!(upstream && path === "/Users/runner") && contents.includes(path + "/")) return true;
  }
  if (contents.includes("/var/folders/") || contents.includes("/Volumes/")) return true;
  // Some shells contain literal /tmp examples. Check specific build
  // directories there and reject all private temp paths in our app.
  if (executable === "agents-ui" && contents.includes("/private/tmp/")) return true;
  const text = contents.toString("latin1");
  if (!upstream && contents.includes("/Users/runner/")) return true;
  return /\/Users\/(?!runner\/)[^/\0\r\n]{1,255}\//.test(text)
    || /\/tmp\/[^/\0\r\n]{1,255}\/(?:frontend|dist|target|src-tauri|node_modules)(?:\/|\0|$)/.test(text);
}

function checkApp(app, architecture) {
  if (!app) throw new Error("Pass the path to the bundled macOS app");
  if (architecture && !architectures.has(architecture)) throw new Error("Unexpected DMG architecture");
  let required = architectures.get(architecture);
  for (const name of ["agents-ui", "agsh", "nu", "zellij"]) {
    const file = join(app, "Contents", "MacOS", name);
    if (!lstatSync(file).isFile()) throw new Error("Expected a regular file for " + name);
    accessSync(file, constants.X_OK);
    const archs = execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/);
    if (name === "agents-ui") {
      if (required && required.length !== archs.length) throw new Error("App architecture differs from DMG");
      required ??= archs;
    }
    if (!required.every(arch => archs.includes(arch))) throw new Error("Missing CPU architecture in " + name);
    const contents = readFileSync(file);
    if (name === "agents-ui") {
      if (contents.includes("/.DS_Store")) throw new Error("Finder metadata in packaged web assets");
      for (const path of [
        ...Object.entries(desktopAssets).flatMap(([folder, names]) => names.map(name => "/" + folder + "/" + name)),
        "/pdfjs/cmaps/78-EUC-H.bcmap", "/pdfjs/iccs/CGATS001Compat-v2-micro.icc",
        "/pdfjs/standard_fonts/LiberationSans-Regular.ttf", "/pdfjs/wasm/openjpeg.wasm",
      ]) {
        if (!contents.includes(path)) throw new Error("Missing packaged asset " + path);
      }
    }
    if (containsBuildPath(contents, name)) {
      throw new Error(`Machine-local path in ${name}. Rebuild with scripts/build-macos.sh.`);
    }
  }
  console.log("Checked desktop assets, executable permissions, CPU architectures and machine-local paths in the app and three sidecars.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) checkApp(process.argv[2], process.argv[3]);

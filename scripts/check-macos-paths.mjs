// Inspect the binaries that will actually ship, including prebuilt sidecars.
// Avoid printing any private strings that the check finds.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = process.argv[2];
if (!app) throw new Error("Pass the path to the bundled macOS app");
const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const paths = new Set([
  root, homedir(), process.env.HOME, process.env.CARGO_HOME, process.env.RUSTUP_HOME,
  resolve(process.env.AGSH_DIR || join(root, "../agsh")),
].filter((path) => path && path !== "/"));

for (const name of ["agents-ui", "agsh", "nu", "zellij"]) {
  const contents = readFileSync(join(app, "Contents", "MacOS", name));
  // Upstream nu and zellij contain GitHub's shared /Users/runner/ build paths.
  const local = [...paths].some((path) => path !== "/Users/runner" && contents.includes(path + "/"));
  const userPath = /\/Users\/(?!runner\/)[^/\0\r\n]{1,100}\//.test(contents.toString("latin1"));
  if (local || userPath || contents.includes("/private/var/folders/")) {
    throw new Error(`Machine-local path in ${name}. Rebuild with scripts/build-macos.sh.`);
  }
}
console.log("Checked macOS app and all three sidecars for machine-local paths.");

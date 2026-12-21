#!/usr/bin/env node
// Opt-in macOS integration test. FFmpeg only creates and checks fixtures.
// The application uses its own Rust loader, native player and image generator.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const backend = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const app = join(backend, "target/debug/agents-ui");
const ssh = process.argv.includes("--ssh");
assert.equal(process.platform, "darwin", "Native playback tests require macOS");
if (ssh) {
  assert.match(process.env.AGENTS_UI_SSH_E2E_CONTAINER ?? "", /^[0-9a-f]{64}$/);
  assert.match(process.env.AGENTS_UI_SSH_E2E_PORT ?? "", /^\d+$/);
}
const fixtures = mkdtempSync(join(tmpdir(), "agents-native-media-"));
const run = (binary, args, opts) => execFileSync(binary, args, {
  cwd: fixtures, timeout: 90_000, maxBuffer: 8 << 20, ...opts,
});
const ffmpeg = (args, input) => run("ffmpeg", ["-v", "error", ...args], { input });

function movie(name, timing) {
  // 16 luminance blocks encode the frame ordinal, visible to the Rust
  // AVPlayerItemVideoOutput probe and independently in the captured PNG.
  const strip = Buffer.alloc(512 * 64 * 600);
  for (let frame = 0; frame < 600; frame++) {
    const row = Buffer.alloc(512, 16);
    for (let i = 0; i < 16; i++) if (frame & (1 << i)) row.fill(240, i * 32, (i + 1) * 32);
    strip.fill(row, frame * 32768, (frame + 1) * 32768);
  }
  const pts = timing === "variable" ? ",setpts='if(lt(N,300),N*2,N+300)'"
    : timing === "hold" ? ",setpts='if(eq(N,0),0,N+300)'" : "";
  ffmpeg(["-f", "rawvideo", "-pix_fmt", "gray", "-s", "512x64", "-r", "30000/1001", "-i", "-",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-shortest",
    "-vf", "pad=640:360:0:0:gray" + pts,
    "-fps_mode", "vfr", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-bf", timing === "hold" ? "0" : "3",
    "-g", "60", "-c:a", "aac",
    "-movflags", timing === "fragment" ? "+frag_keyframe+empty_moov" : pts ? "+faststart" : "+use_metadata_tags",
    name], strip);
}

function exercise(name, video) {
  const local = join(fixtures, name);
  const remote = "/home/tcshuser/" + name;
  if (ssh) run("docker", ["cp", local, process.env.AGENTS_UI_SSH_E2E_CONTAINER + ":" + remote]);
  const out = run(app, ["--check-native-media", ssh ? remote : local, "--transport", "--scrub",
    ...(ssh ? ["--target", "ssh://tcshuser@127.0.0.1:" + process.env.AGENTS_UI_SSH_E2E_PORT] : []),
    ...(video ? ["--frames", "--pixel-id"] : [])],
  { encoding: "utf8", env: ssh ? process.env : { ...process.env, HOME: fixtures } });
  assert.match(out, /^transport .+ ok$/m);
  const line = key => out.split("\n").find(s => s.startsWith(key + " ")).slice(key.length + 1);
  const initial = JSON.parse(line("open"));
  assert.equal(!!initial.width, video);
  assert.equal(initial.playing, false);
  assert.ok(initial.fetched < statSync(local).size, "opening read the entire file");
  assert.ok(JSON.parse(line("pause")).time > initial.duration / 4);
  const passes = Array.from(out.matchAll(/^drag \d decoded (\d+) reused (\d+).* reads (\d+) bytes (\d+)$/gm));
  assert.equal(passes.length, 3);
  assert.equal(passes[2][3], passes[1][3], "warm scrub made extra reads");
  assert.equal(passes[2][4], passes[1][4], "warm scrub fetched extra bytes");
  if (video) {
    assert.ok(Number(passes[2][2]) > 0, "no decoded previews reused");
    const reference = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "frame=best_effort_timestamp_time", "-of", "json", name])).frames;
    assert.equal(reference.length, 600);
    const seek = reference.findLastIndex(f => Number(f.best_effort_timestamp_time) <= initial.duration * .8 + 1e-6);
    for (const [action, expected] of Object.entries({ seek, previous: seek - 1, next: seek, begin: 0, last: 599 })) {
      const shown = Number(line("pixel " + action).split(" ")[0]);
      const state = JSON.parse(line(action).replace(/^\d+ /, ""));
      assert.equal(shown, expected, name + " displayed the wrong frame after " + action);
      if (state.frame !== null) assert.equal(state.frame, expected + 1);
      const image = ffmpeg(["-i", "-", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
        Buffer.from(line("png " + action), "base64"));
      assert.equal(image.length, 640 * 360);
      let captured = 0;
      for (let bit = 0; bit < 16; bit++) if (image[32 * 640 + 16 + bit * 32] > 128) captured |= 1 << bit;
      assert.equal(captured, shown, "capture differs from native player");
    }
  }
  console.log(`${name} passed, ${initial.fetched} bytes at open, ${passes[2][2]} preview hits`);
}

try {
  if (!ssh) execFileSync("cargo", ["build", "--locked", "--bin", "agents-ui"], { cwd: backend, stdio: "inherit" });
  const clips = ["B frames", "variable", "hold", "fragment"];
  for (const clip of clips) movie(clip + ".mp4", clip);
  ffmpeg(["-f", "lavfi", "-i", "sine=sample_rate=48000:duration=70", "music.wav"]);
  ffmpeg(["-i", "music.wav", "music.flac"]);
  for (const clip of clips) exercise(clip + ".mp4", true);
  for (const name of ["music.wav", "music.flac"]) exercise(name, false);
} finally {
  rmSync(fixtures, { recursive: true, force: true });
}

# Media Player

Open a video or audio file in the project explorer, choose **Media Player** from the viewer switcher, or use **Open in Canvas**. The player runs inside the existing macOS window. An SSH badge shows how many file bytes have arrived. Hover over the badge for read and cache counts.

Click the time readout to jump to a time such as `01:02.500`. Click the frame number on indexed movies to jump to a specific frame, starting at 1. Drag the timeline to preview a section. Releasing it performs an exact seek and resumes only if playback was running before the drag. Frame steps pause playback.

| Shortcut in the player | Action |
| --- | --- |
| Space or K | Play, pause or replay |
| Left / Right or comma / period | Previous / next video frame when supported, otherwise skip five seconds |
| J / L or Shift + Left / Right | Back / forward five seconds |
| Home / End | First / last position |
| M or Up / Down | Mute or adjust volume |
| F / Escape | Expand / return to the tab or Canvas window |

The controls also include looping and playback speed. Hiding a Canvas window pauses its player. Switching editor tabs preserves the playhead and settings for the open tab.

## Playback and seeking

Rust manages the file, cache, seek queue and native display layer. AVFoundation supplies the decoder and a single audio and video clock. The webview hosts the controls and reports the visible region of the window. Playback and scrub frames stay native. No external player, local streaming server or remote media helper is required.

- Codec support depends on macOS and the hardware. H.264 with AAC in MP4 or MOV is a good starting point. The viewer also handles supported ProRes, MP3, M4A, WAV, FLAC, AIFF, CAF and other system-decodable files. Some containers such as Matroska or WebM may be unavailable even when the underlying codec is supported. **Open bytes** remains available on decoder errors.
- For MP4 and QuickTime movies the player reads presentation times, frame reordering and edits from sample tables. A variable-rate movie uses its individual timestamps. For tracks without a usable table, including fragmented movies, the native sample cursor can step in presentation order when the decoder exposes one. Frame numbers are shown only for indexed tracks. Some compressed audio containers supply an estimated duration.
- SSH reads use the project's SSH transport and a regular file inside the workspace. The player checks file identity on reads. If an export replaces the file, retry to open the new version. Remote streaming requires support for on-demand byte ranges from macOS.
- The cache uses 8 KiB pages and batches adjacent misses up to 2 MiB. Overlapping requests share in-flight data. Playback refills ahead of the decoder. During a drag, the player uses keyframes and sample sizes to fetch the dependencies of the latest preview, including on backward seeks. It retains up to 128 MiB of file data and 32 MiB of preview images in memory across players. A recently closed tab can reuse its file cache after a version check.
- No full copy is staged. A first seek into uncached content still needs network and decoding time. Very small files can fit in one read, fragmented containers may need metadata from many offsets and watching a whole movie will naturally transfer its contents. Evicted ranges can be requested again.

## Agent access

`open_file_viewer_tab` accepts `mode` set to `media` or `auto`. `file_viewer_snapshot` includes playback metadata and the frame number when available. `capture_screenshot` with the file viewer target returns the decoded video frame as a PNG. Audio tabs provide metadata only.

## Verification

Run the following checks from the desktop directory. The opt-in macOS playback tests use FFmpeg and ffprobe only to generate fixtures and check reference timestamps and pixels. The native player runs muted. The SSH variant needs Docker and creates a temporary loopback SSH server.

```sh
node --test scripts/check-media-viewer.mjs
(cd src-tauri && cargo test --locked --bin agents-ui -- media::)
node scripts/test-native-media.mjs
bash scripts/ssh-e2e/run.sh --media
```

The playback checks decode frame numbers embedded in the video through both the native player output and the capture path. They cover constant and variable frame rates, long stills with continuous sound, fragmented MP4, WAV, FLAC, rapid stepping, replay, looping and warm scrub reads.

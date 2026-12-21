# Terminal, agent and Project Canvas performance on macOS

On macOS 14 and newer, the existing main window presents regular terminals,
split panes, canvas terminals and fitted remote displays through Metal.
The app uses its web renderer on other platforms,
when the GPU is unavailable, and during interactions that need web content.
The same saved projects, sessions and canvas layouts work with both paths.

## Measuring a workspace

Open **Workspace Performance** in the command palette. The panel samples
cumulative counters once a second while open. It includes PTY traffic,
terminal priority counts, native process memory and CPU time, input queue
and write time, parser time, Metal command encoding, background glyph
rendering, GPU time and drawable presentation latency. The timings are
approximate upper bounds in 0.25 ms
buckets. Values over 64 ms share the overflow bucket. Presentation starts at
the beginning of a native frame. Input timing stops after the PTY write.
Neither measure includes the remote process responding to a keystroke.

For a switching test, open several terminals and alternate between tabs,
then switch projects. The **Tab selection** and **Project selection** rows
time a selection of a mounted terminal until its textarea has keyboard
focus. They exclude opening shells, canvas navigation, and requests that
never acquire focus. **Terminal switch** measures the interval from receipt
of a changed set of terminal surfaces by the native command to the drawable
acknowledgement. This excludes the initial click, React work and inbound IPC.
Prepared and cold counts measure frame availability when subscribing, including
returns from menus. Direct dispatch bytes count eligible PTY data before any
web queue splitting or fallback. Binary reads include retries. The wait
counter counts times an individual output producer had to wait for its
parser. Traffic counts exclude serialization overhead.

The native process counters exclude WebKit helper processes. Diagnostics
contain no terminal text, remote pixels or session identifiers. The panel
itself is a dialog, so opening it suspends the Metal overlay. Exercise the
workspace first, then open the panel to inspect the recorded workload.

## Ownership and frame scheduling

- React owns the sidebar, camera, window chrome, focus, links, menus, editor,
  browser and persistence. CanvasWindow and the existing session components
  remain mounted through renderer changes.
- The layout hook in `src/canvas/nativeCanvas.ts` measures viewport-relative
  rectangles and submits the front-to-back stack, including ordinary widgets.
  Rust resolves parent links and calculates visible content by subtracting
  higher windows from the viewport-clipped rectangles. The renderer uses
  Metal scissors and skips covered surfaces. Highly fragmented surfaces
  fall back to their web content.
- During pan, pinch, drag and resize, the hook sends only the latest relative
  transform or dragged rectangle. At most one motion request is in flight.
  Layout revisions and motion sequence numbers reject late work. The native
  scene moves linked descendants together. Pinching keeps terminal grids
  stable until the final zoom, when windows are fitted at screen resolution.
- Tauri accepts these commands only from the main webview. A transparent
  click-through NSView shares its window and parent. Metal and native
  browser tabs use the same conversion from CSS pixels to AppKit points.
  A full-size WKWebView can begin above the page. Match the CSS viewport
  at the current page zoom to the view bounds before applying a title bar
  inset. The backing scale only affects the final pixel conversion.
- The workspace clips both native views at the sidebar and scrollbars.
  The terminal grid has a separate content clip below its header, leaving
  room for the shell integration gutter. A grid that no longer fits stays
  in WebKit until it has been resized. At very small overview scales the
  title stays draggable and the last usable PTY size is preserved. A
  terminal that held focus regains it when the grid returns unless another
  control took focus. Find stays at workspace size below the floating
  windows so its controls remain accessible throughout a zoom gesture.
- The layer stays transparent until the matching drawable is presented.
  Only acknowledged items suppress redundant drawing. Menus and dialogs
  hand presentation back to the webview. A slide panel or notification
  obscuring a terminal also restores its web rendering. The layout hook
  tracks these elements as the DOM changes. A synchronous pane switch
  checks pending mutations before measuring visible overlays. The display
  link sleeps while idle.
  Switching between canvas, split and regular layouts reuses this layer.
  Hiding the document or losing the web content process detaches it.
  A Metal allocation, encoding or submission failure hands the affected
  layout back to WebKit. Late errors from an old layout are ignored unless
  an upload failed for the glyph atlas still used by the current layout.

## Terminals

On macOS each PTY owns an alacritty_terminal grid with 5,000 lines of
scrollback. The emitter advances the parser directly, including while the
project is hidden. When a background output burst ends, the emitter prepares
an immutable frame. Reopening a terminal can immediately reuse that frame.
Incoming bytes and resizes invalidate it. If the grid is busy, the first
frame is prepared asynchronously while the webview remains available.
A cold subscription requests its own frame. The first change to a
published grid wakes the worker. Further changes before the next snapshot
advance the same parser and scrollback without queueing additional wakes.
A worker publishes changed portions of dirty rows, including wide glyph
boundaries and combining marks. Six adjacent rows share a cached Metal
buffer. Cursor-only changes can reuse all the text geometry. The worker
skips busy screens on each pass and retries them independently.

Rust starts a shared background job to compile the Metal pipeline and
prepare the two ASCII font weights. A new frame reserves slots for other
glyphs and packs them into atlas rows. Core Text draws into a staging
buffer off the main thread, with up to four workers for large batches.
Their timing includes queue delay. One pending frame per view holds its
draw commands until all the masks are ready. The GPU uploads the rows
before drawing the frame. Changing projects while this runs can reuse
the glyphs without presenting the old layout. A late terminal snapshot
cannot replace a newer prepared grid on return to a project.

Rust supplies decoded print runs, line breaks, colours, cursor movements
and common mode changes to the xterm 5 buffer. A guarded adapter sends
these actions to xterm's handlers in write order. The original bytes stay
available for recovery and compatibility. Fragmented sequences, protocol
queries, OSC, custom handlers, and split or mixed batches use xterm's parser.
Hidden terminals skip glyph painting. Each xterm opens directly with its
canvas renderer where supported. The 48 million pixel budget applies to
recently hidden backing stores only. When the budget is exceeded, the
oldest layers release their pixels. Where xterm supports immediate resume,
the app detaches inactive DOM roots after focus moves, including those
with warm backing stores. Their terminal objects, buffers, scroll positions, protocol
handlers and selections remain live. On activation the same root returns
before keyboard focus, and its scrollbar follows the live buffer after
the fit. xterm restores the backing scale and repaints the entire grid
before the first partial redraw. If a switch happens inside an animation
callback, a one-shot layout observer runs the pending full xterm refresh
before the newly attached canvas can paint empty. It leaves newer frames,
partial draws and normal scrollbar synchronization alone.
These optimizations check the installed renderer’s capabilities. A failed
allocation on startup falls back to the DOM renderer immediately. If a
running renderer fails, its replacement waits until the current layout
pass ends. Closing the terminal or installing a new renderer cancels the
pending replacement. The terminal keeps its buffer and focus throughout.
A font change resynchronizes the scroll area. When resizing clamps the
scrollbar at its old bottom, output can arrive before WebKit delivers the
scroll event. Synchronize before xterm handles that event if the buffer is
also following output. A reader in scrollback keeps their position.

The existing xterm buffer remains synchronized through PTY events. It handles
input, IME, accessibility, terminal protocol replies, OSC 52 consent, clipboard
selection, scrollback interaction, inline search and resize negotiation.
The renderers may differ for complex glyphs and uncommon escape sequences.
The webview can resume drawing without a new shell or replay request.

The first chunk of a burst is delivered immediately. Further output uses
fixed deadlines of 4, 8, 32 or 64 ms for interactive, visible, background
or inactive terminals. Large batches flush early. Promoting a tab wakes
the emitter if it is waiting to flush a trailing batch. The native activity parser
tracks split control sequences across reads, keeping terminal metadata
out of the working indicator. Renderer recovery retains its separate replay
buffer and monotonic sequence numbers.

### Input order and large pastes

Each PTY has one web input queue shared by typing, pastes, prompt buttons,
automation and terminal protocol replies. Rust reserves a single turn for
the prompt and its delayed Enter keys, shared with MCP and socket writes.
The Rust task releases the blocking thread during the delay. Reconnects
that need a last-minute check of the destination keep that check and the
delay in the web queue. Changing focus leaves those writes in place.
Focus and cursor reports do not count as a user answering an agent.
Multiline bracketed pastes do not supply automatic restore commands.

On macOS the renderer handshake enables raw UTF-8 input at 128 Ki UTF-16
code units and above. Rust uses the same per-session writer and recording
rules for both input formats. A failed write is never automatically retried,
since a partial write might already have executed a command.

On macOS, large simultaneous PTY writes can contend in the OS. Rust
gives them 4 KiB turns across PTYs. Each turn waits up to 32 ms for the
preceding turn to start and up to 1 ms for its write to finish. A timeout
allows the next PTY to proceed independently. Each writer still sends
every byte in order. Inputs up to 4 KiB bypass cross-PTY scheduling.

### Output delivery and recovery

- Each live PTY has an ordered Rust output stream. Short interactive writes
  can go directly to xterm. Bursts use a binary pull command with a 512 KiB
  batch target, giving the foreground panes first access. The renderer
  merges direct, replay and binary packets by sequence number. It credits
  a whole packet only after its last character passes xterm's parser.
  Rust counts the packet headers and payloads while selecting each page,
  then allocates the response once and copies outside the stream locks.
- The web queue gives each foreground pane up to 128 Ki UTF-16 code units
  per pass. Background terminals share 256 Ki per frame and can use one
  additional half-sized pass between frames. While the document is
  hidden, posted messages drive outstanding work even if WebKit throttles
  animation frames and timers. A timer provides a fallback. A paused
  parser wakes its own queue when it catches up.
- The native high water marks are 256 KiB or 256 packets, plus at most one
  producer batch. If a reader falls behind, only that PTY waits, outside
  shared locks. The OS may eventually throttle a writer. This keeps memory
  bounded without evicting unparsed text on tab switches. Lost responses
  can be retried from the same cursor. A quiet credited PTY has no polling
  timer. EOF leaves any unread bytes available during the child wait and
  automatic reconnect waits for the final parser callback.
- The two-minute cleanup of inactive exited terminals checks the tab's
  current state, including unfocused split and canvas panes. It leaves
  visible terminals and unfinished parser work in place.
- Switching tabs, projects and canvas layouts keeps both grids live.
  A WebContent process restart is a separate recovery path. It can replay
  the last 512 KiB per terminal, with an explicit warning if older output
  has expired. The foreground session attaches first. Subsequent requests
  can adopt up to four known sessions at a time after Rust checks their
  identities and exit state. A mismatch falls back to normal restoration.
  The adoption command cannot launch a shell or replay a command.
  The status bar shows restore progress. Opening background tabs leaves
  the foreground Metal surface in place. Routine update announcements
  also stay in the status bar so they do not obscure a running terminal.
- The replay ring packs short writes into pages up to 4 KiB. It retains
  the original UTF-8 packet boundaries, so eviction and overlapping reads
  preserve exact sequence numbers. A renderer can request contiguous
  pages in one record. If direct output overtakes a page, the reader
  retries from the first missing packet. Older clients receive separate
  records. Live writes retain individual activity flags.
- On wake, Rust checks the requested live session IDs and returns only
  missing sessions and their final output sequence when available.
  Reattaching to the same SSH PTY keeps its existing terminal and scrollback.
  Ordinary window resizes after a recent heartbeat skip wake recovery.
- PTY resize calls are serialized per terminal. A drag retains the latest
  pending size while the previous request finishes. Rust applies the OS
  resize and the corresponding grid change together off the UI thread.
  A newly selected inline terminal fits before native layout submission.
  Persistent-session detach queues behind pending input on that PTY.
  Removing a session from the project list also retires its renderer
  queue, including during bulk removal and replacement after a disconnect.

For recognized agents on macOS, the PTY emitter owns idle deadlines and
ignores redraws immediately after a resize. It sends working and idle
transitions with a registration revision. For runs lasting at least three
seconds, it inspects the last 25 grid rows for approval prompts, masks
hidden text and returns at most 140 characters. Explicit shell exit codes,
bells, notifications and hooks keep their existing handling. The sidebar,
tray and activity controls subscribe independently of the React app shell.

### History, search and shell integration

The command palette searches rendered history on at most three Rust workers.
A newer query cancels the previous search between sessions. Live histories
up to 512 KiB reuse their text and case-folded index until the grid changes.
Longer histories are still searched in full. Open exited tabs share an
8 MiB budget for original search text, plus their lazy lowercase indexes.
This cache is in memory only. Closing a tab or replacing the renderer
releases its entry. An absent native entry uses that tab's xterm buffer.
Both paths join soft wraps, skip wide-character padding and mask hidden
cells. The web fallback yields between sessions. Keyboard selection follows
the chosen item as results arrive, even when its row moves.

The palette and command timeline mount the visible rows plus a scroll
margin. OSC 133 command boundaries share xterm markers where possible.
The integration captures the command before scrollback eviction and
separates the final output line from a prompt on the same row. Dense
marker histories get shorter parser slices so xterm can yield during
scrollback trimming. Shell completions are delivered independently of
animation frames. The bridge groups up to 32 adjacent shell events, with
a 64 Ki character batching target.

### Agent and API output

The agent panel uses a separate ordered Tauri channel for each running
prompt. Rust frames newline-delimited records across pipe reads, including
split UTF-8 characters and a final line without a newline. It combines
adjacent text, thinking and indexed tool-input deltas in the same block.
The original parser handles provider metadata, tool identities and final
messages. The process waiter wakes on exit or cancellation. It joins
both readers before reporting completion, with a shared one-second grace
period if a descendant inherits the pipes.

Tool updates in one render pass can share a private copy of the active
message's tool list. Published messages remain immutable. Streamed replies
reuse rendered Markdown blocks only at complete boundaries identified by
the parser. Replacements, footnotes, reference definitions and editable
notes use full parsing. Prism still tokenizes complete code blocks during
streaming. React reuses rows only if the language, text, empty-line flags
and token classes all match, including after a multiline comment changes.

For long open code fences (32 Ki UTF-16 code units and up) in a live
chat, a worker runs the existing Prism grammar. It transfers only the
changed suffix of the token stream. The renderer uses a result only when
both source text and language match the parsed block. The first snapshot
renders directly. While a parse is pending, the chat run retains the
complete reply and queues its newest snapshot. A worker fault or 150 ms
wait falls back to local highlighting. Completion and Stop publish the
full reply immediately, independently of any worker.

Opening or closing an unchanged chat skips the conversation write.
Edits keep the existing 500 ms debounce and completion saves immediately.
Saved chats retain their separate local storage limits of 20 conversations
and 32,768 characters per message body, thinking block or tool result.

When MCP is enabled the PTY writer appends directly to the buffer for that
session. Rust keeps up to 50 completions per terminal. Prompt waiters
receive fresh prompts and release their registration on timeout. Reading a
reply consumes the buffered data once. Concurrent readers register their
waiter before checking again, and cancellation releases the registration.
The existing 200 KiB limit applies separately to each agent buffer and
returns an overflow notice if reached. This is independent of terminal
scrollback and parser acknowledgements.

After exit, the agent can still read output while the backend retains the
session for recovery. A delayed cleanup releases unread output and shell
metadata for removed sessions. It waits at least ten seconds after exit
to allow final event handlers to run. The cleanup checks the retained exit
records in batches and stops when the work is done. Switching projects,
hiding terminals and changing canvas layouts never schedule retirement.

Socket clients have independent event queues. Rust caches each terminal's
matching destinations until a subscription changes. A slow client can
still receive a gap notice for its own backlog. A terminal outside the
client's subscriptions cannot crowd out its subscribed terminal output.

## VNC

A VNC connection started in Canvas View can feed a native pixel decoder from
the existing authenticated RFB relay. It uses one stream and one Metal
texture shared by every crop of a desktop. The worker supports Raw, CopyRect,
RRE, Hextile, ZRLE, Tight fill, RGB and palette data, and Tight JPEG via
ImageIO. ZRLE and Tight use the macOS system zlib. The relay combines up to
eight immediately readable fragments into one WebSocket frame. It never
waits for a second fragment or the decoder. The decoder queue holds up to
64 chunks of 64 KiB and can pack adjacent unread fragments. Desktop size
updates preserve the common rectangle. Desktops are limited to
34 million pixels. The worker coalesces up to eight sparse regions, stages
their strided pixels in Metal buffers off the main thread, and permits one
upload batch in flight through GPU completion. The main thread submits
the blit commands. Uploads pause when all crops
are covered. A 7680 × 2160 native RGBA buffer uses about 63 MiB in addition
to the GPU texture and web viewer.

noVNC remains connected over the existing local WebSocket. It handles input,
clipboard, cursor and display geometry and keeps its fallback master current.
The native pixel path avoids WebKit readback and pixel IPC while active.
When a complete noVNC update contains distant small changes, the web
viewer can copy the changed regions separately. An incomplete update or
unrecognized display uses the original noVNC commit.
Connections opened outside Canvas View use the existing mirror. Unsupported
encodings, invalid geometry, decoder errors and queue overflow also use the
mirror, which sends bounded damage tiles or compressed JPEG regions from
the committed master. A failed mirror leaves the web canvases in charge.

## Project switching

Returning to a project uses the existing session index to find its
remembered terminal, including a selected exited tab. While closing or
restoring tabs the replacement list takes precedence. If the remembered
tab is unavailable, the app picks the first live tab in sidebar order
in a single pass, then falls back to another open tab.

In WebKit, changing focus can trigger work across the entire document
when a stylesheet uses `:focus-within`. That makes terminal switches slower
as an unrelated transcript grows. `src/utils/workspaceFocus.ts` tracks
the focused control's containing rows and marks them for styling. The
editor uses the same marker for Monaco hover controls on Apple WebKit.
If those bundled rules are unavailable or read-only, they keep their
original selectors. The transcript stays mounted and selectable.

The toolbar, split titles and status indicators use a `ResizeObserver`
to adapt to the width available beside other panels. Crossing a breakpoint
updates the element's attributes directly. This avoids extra WebKit layout
passes for size queries on every focus change. A terminal becomes a size
query container only while its inline Find controls are visible.

The file explorer restores its saved scroll position and projects only
the rows needed for the current viewport. A warm tree revalidates after a
short delay so passing through a project does not start a flurry of local
or SSH watches. Rust compares fresh directory listings with the requested
snapshot and returns the changed range. The cache holds up to 128 snapshots
with a 12 MiB size budget. A miss returns a complete listing. Watcher
updates invalidate pending reads. The editor can reuse a complete validated
text sample from its file probe, avoiding a second read for small files.

The workspace file picker asks Rust for paths in breadth-first order.
The first nonempty batch arrives immediately. Local samples visit up to
160 folders and 1,200 files. SSH samples visit up to 45 folders and 450
files, requesting up to eight folders in one supervised command. Each folder
contributes up to 60 files in the native search order, with hidden names
last. The UI ranks and sorts the results in the user's locale. A query
of two or more characters searches beyond the sample. Changing a query
cancels the older search while leaving the sample available. Closing the
picker or switching roots cancels both. Selection follows the file path.

On Unix a single worker monitors the child process and pipes for short
SSH commands, shell probes, Zellij helpers and agent CLI registration.
Pipe readiness wakes the worker for input or output. Cancellation checks
continue while waiting for a worker slot, a per-host connection or a
response. Output limits, deadlines, process group cleanup and the
single-attempt policy for remote writes apply even if the child has
stopped reading. Cancelling a file search
leaves the shared connection and unrelated terminal sessions alone.
Persistent terminals attach directly when there is only one possible socket
directory. A legacy directory triggers fresh lookups in priority order.

Selection-only autosaves send identifiers and a writer revision. Rust
checks the prior save and the identity of the on-disk file before updating
the selection. Changed project data or an unknown base uses the full save
path. Local machine status uses Mach counters when available. CPU usage
reflects the busy fraction of host ticks between samples. Remote status
requests for the same host share in-flight work and retain their original
refresh deadline across quick switches.

Dragging a divider previews its size at most once per frame. Only the
released size updates application state. Leaving a project mid-drag
discards the preview. Terminal grids reflow at most once per 30 ms during
the drag, with a final fit on the first frame after release. While
resizing the agent panel, the browser can
defer offscreen replies at their measured heights. The visible message
stays anchored, or the last line stays in view if already following it.
Releasing the divider restores full layout.

## Verification

For an interactive comparison, start each build fresh on the same display
with the same window size and project set. Visit each terminal once. Run
the same sequence of tab and project switches first with quiet shells,
then with background output. Include a large open transcript and a
scrolled file explorer. Compare the median and p95 in **Workspace
Performance** after each run. Record the sample counts, display refresh
rate and whether the native renderer was active. Keyboard focus can arrive
before the first frame. The focus and native display measurements start
at different points and should be reported separately.

Check continuity independently of timing. Select a line in scrollback,
switch away, resize the app, and return. Check the selection, the line
under it, and the direction of the first scroll. In another terminal,
follow a running command to its final line and check its exit status.
The automated dispatch test compares every retained line across four
live xterm buffers while alternating the foreground tab and resizing.
The native PTY test checks every byte with a deliberately slow consumer.

Check the first and last rows in a single tab, both split directions, and
floating and maximized canvas windows. Repeat at fractional page zoom.
Click near the right edge, then narrow the pane. A click alone should
leave the selection empty. Zoom a focused terminal out to its title
and back. Repeat with Find open and check that typing still edits the
query. Open the command palette over a browser tab, then dismiss it and
verify that the same page returns. With Files open, shrink the window
from desktop width to a narrow split. The toolbar should change density
without scrolling the page or triggering a resize error. Pan every window
off screen and choose **Bring windows into view**. Check that the camera
frames the same layout and hidden windows stay hidden.

Run the following from the desktop root. The AppKit test requires a macOS
GUI session. Its hidden test window checks focus, window count, coordinate
conversion with opaque and transparent title bars at several page zooms
and fractional view sizes, presentation after suspension, switching and
teardown. A GPU readback verifies that both newly drawn and cached grids
leave the header, gutter and gap between split panes transparent. The test
cycles through 48 synthetic terminal grids on an offscreen Retina target
and reports encoder start to GPU completion. This excludes display refresh.
It also verifies glyph masks across strip boundaries, switching and
teardown during rasterization, and recovery after atlas exhaustion.
The full-desktop upload timer measures main-thread submission alone.
Staging, GPU completion and readback are outside that timer.

```sh
node scripts/check-project-canvas.mjs
node scripts/check-display-recovery.mjs
node scripts/check-native-projection.mjs
node scripts/check-terminal-clipboard.mjs
node scripts/check-terminal-dispatch.mjs
node scripts/check-terminal-delivery.mjs
node scripts/check-agent-stream.mjs
node scripts/check-palette-results.mjs
node scripts/check-session-restore.mjs
node scripts/check-directory-updates.mjs
node scripts/check-divider-drag.mjs
node scripts/check-host-health.mjs
node scripts/check-workspace-writer.mjs
node scripts/check-vnc.mjs
(
  scratch="$(mktemp -d)" || exit 1
  trap 'rm -rf "$scratch"' EXIT
  xcrun clang -fobjc-arc -fblocks -mmacosx-version-min=11.0 \
    scripts/check-native-canvas.m -framework AppKit -framework Metal \
    -framework QuartzCore -framework WebKit -framework CoreText \
    -framework CoreGraphics -framework ImageIO -lz -o "$scratch/check-native-canvas" &&
    "$scratch/check-native-canvas"
)
cd src-tauri
cargo test --locked --bin agents-ui -- workspace:: native_canvas:: vnc:: \
  pty::input:: pty::output:: pty::replay:: pty::helper_tests:: pty::renderer_recovery_tests:: directory:: system_stats:: \
  files::picker:: ssh_fs::picker:: ssh_fs::pipes:: bounded_command_supervisor \
  cancelled_picker_releases_waiters ssh_master_gate ssh_op_slots_reserve_headroom \
  api_server::tests:: mcp_tools::tests:: mcp_history_ terminal_events_share \
  agent::stream:: agent::tests::completion_follows agent::tests::fast_child_exit \
  agent::tests::process_exit_and_stop agent::tests::cancelled_preparation agent::tests::registration_keeps
cargo test --locked --bin agents-ui -- pty::input::tests::measure_bulk_paste_scheduling --ignored --nocapture
cargo build --locked --bin agents-ui
target/debug/agents-ui --benchmark-native-canvas --offscreen --retina
target/debug/agents-ui --benchmark-native-canvas --offscreen --retina --streaming
target/debug/agents-ui --benchmark-native-canvas --offscreen --retina --streaming --dense
```

The offscreen diagnostic moves six linked windows in a scene with 16
terminals and two crops of one 7680 × 2160 desktop. Streaming changes all
16 grids and uploads a 512 × 256 patch each frame. Dense mode uses 180 × 64
terminal grids. The diagnostic verifies output pixels and reports p95 CPU
and GPU time over 480 frames. It excludes WebKit layout, IPC, network
traffic and end-to-end input latency.

The optional macOS paste comparison writes 1,330,028 bytes to each of four
fresh raw PTYs in parallel. It alternates ordinary and scheduled writes
and checks the exact bytes at every receiver. It starts no shell. Run it
on a quiet host, since contention elsewhere affects the result.

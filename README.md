# argos

[![CI](https://github.com/ribelo/argos/actions/workflows/ci.yml/badge.svg)](https://github.com/ribelo/argos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), written in [Blood](https://blood-lang.org/) on top of [`bwl`](https://github.com/ribelo/bwl).

![argos Blood Arena 2D infinite canvas — 8 isolated Chromium sessions and live operator handoff](assets/argos-demo.webp)

*Recorded headlessly via `argos` Blood Arena capture: 8 isolated Chromium sessions and 2 live event terminals on one 2D infinite canvas, including an interactive operator handoff.*

Status: **0.0.2 experimental**. Built and tested with Blood `0.0.28` on `x86_64` Linux (**201** uncached native tests, all 201 passing under `BLOOD_RT_SCRUB=1`, **0** lint findings). Release binary is **4.3 MB** (`4,308,512` bytes), linking only `libc.so.6` (zero `libwayland`, `wlroots`, `xkbcommon`, or GPU libraries). Verified live against `foot`, `Alacritty`, `google-chrome-stable`, LibreOffice Calc, GTK4 (`gtk4-demo`), and Qt6 (`kcalc`), with live `attach` tested on `niri`.

## Measured Multi-Seat Reality ([`docs/multi-seat-matrix.md`](docs/multi-seat-matrix.md))

Sending 60 alternating pairs of Shift-held `A` and lowercase `b` taps plus concurrent drags across two windows (each cell: `A/b` counts out of 60 each; drag success left/right):

| Application | `seat0`, distinct clients | `seats 0+1`, separate | `seats 0+1`, shared |
|---|---|---|---|
| `foot` | **60/60**; yes/yes | **60/60**; yes/yes | **60/60**; yes/yes |
| `Mousepad` | **60/60**; yes/yes | **60/60**; yes/yes | 60/60; no/yes |
| `FeatherPad` | **60/60**; yes/yes | **60/60**; yes/yes | 0/60; no/yes |
| `Chrome` | **60/60**; yes/yes | `— NotBound` (`-32012`) | `— NotBound` (`-32012`) |

On **`seat0` with separate clients**, all four apps received **480/480** exact letters with zero cross-target leaks. On **two Wayland seats**, Chrome never bound a keyboard or pointer on `seat1`, failing lease acquisition with `-32012 NotBound` before typing. Use `seat0` per-client spoofing for independent Chrome profiles; use extra seats only after checking the [full matrix and method](docs/multi-seat-matrix.md).

## Pure-Blood Wayland Stack

| Layer | Project | Role | Status |
|---|---|---|---|
| Protocol & compositor core | [**`bwl`**](https://github.com/ribelo/bwl) | Pure-Blood Wayland wire codec, 43 protocol bindings, multi-World compositor & client library | Public (`0.1.0`) |
| Headless agent WM | **`argos`** | Headless window-centric virtual Wayland WM ("tmux for Wayland desktops") + Agent-WM v1 MCP | Public (`0.0.2`) |
| Visual reflex executor | [**`skybleed`**](https://github.com/ribelo/skybleed) | God-mode MCP & CLI desktop reflex runner + embedded PsychoScript VM over `argos`, `niri`, and `pnyx` | Public (`0.2.0`) |
| Full desktop compositor | [**`pnyx`**](https://github.com/ribelo/pnyx) | Scrollable tiling Wayland compositor built on `bwl` with isolated Agent Worlds and concurrent seats | Public (`0.0.1-dev`) |

## Quickstart

### Build (zero Wayland/GPU deps, links only `libc.so.6`)

With Nix (provides Blood `0.0.28` + `clang`):

```sh
nix develop --accept-flake-config -c blood pkg fetch
nix develop --accept-flake-config -c blood build --opt 3 argos.main -o ./argos
```

Or with local Blood `0.0.28` + `clang` on `PATH`:

```sh
blood pkg fetch
blood build --opt 3 argos.main -o ./argos
```

### MCP setup (1-paste config)

Wire `argos mcp` into Claude Code, Codex, OpenCode, Cursor, or any MCP-compatible agent:

```json
{
  "mcpServers": {
    "argos": {
      "command": "/path/to/argos",
      "args": ["mcp"]
    }
  }
}
```

Or attach strictly to an already-running session (no `session_start`/`session_stop` tools exposed, `agent.sock` only):

```sh
./argos start --session work &
# MCP server command:
./argos mcp --session work
```

### CLI quickstart

```sh
./argos start --session work &
./argos spawn --session work -- google-chrome-stable https://example.com
./argos wait-window --session work --timeout-ms 15000
./argos windows --session work
./argos shot --session work 1 --out shot.png
./argos click --session work 1 320 240 --expect-seq 1   # pass damage_seq from shot
./argos type --session work 1 "hello world"
./argos wait-damage --session work 1 --since-seq 1
./argos damage-rects --session work 1 --since-seq 1
./argos resize --session work 1 1024 768
./argos close --session work 1
```

Attach live from your host Wayland desktop, or record a 1080p60 canvas MP4 headlessly:

```sh
./argos attach --session work
./argos attach --all --follow-handoff
./argos record-canvas --out demo.mp4 --sessions work --fps 60 --width 1920 --height 1080
./argos stop --session work
```

## Why

Running desktop browsers or GUI apps for AI agents on a shared X11/Wayland desktop creates focus races, occluded screenshots, clipboard collisions, and messy teardown. `argos` runs one lightweight (4.3 MB binary, ~3.6 MB RSS, ~1 ms startup) headless Wayland compositor daemon per session:

- **Native MCP server (`argos mcp`) + Agent-WM v1 protocol:** Built on Blood's official `pkg/mcp` + `pkg/mcp.stdio` over stdio. Supports both self-managed sessions (`session_start`/`session_stop` with stdin-lifeline teardown and zero orphan daemons) and strict `--session <name>` attach mode over `agent.sock`, plus Agent-WM v1 `hello`, `scene_graph`, `set_window_status`, and streaming `UtteranceLease` (`lease_acquire`, `lease_update`, `lease_commit`, `lease_abort`, `lease_events`).
- **Simultaneous spoofed focus:** Every mapped `xdg_toplevel` stays `ACTIVATED` with independent synthetic keyboard, pointer, and `zwp_text_input_v3` focus so multiple isolated Chrome/Electron/GTK/Qt/terminal windows accept concurrent input without fighting over focus. Negotiates `zxdg_decoration_manager_v1` (borderless SSD) and `wp_viewporter`.
- **Atomic freshness & direct FIFO typing:** `input_batch` and `--expect-seq` reject stale inputs whenever a window commits new damage since `damage_seq`; `damage-rects` and masked `wait-idle --ignore-rect` let callers (such as `skybleed`) ignore blinking carets and animated chrome. `type` sends US-ASCII and BMP Unicode directly over `wl_keyboard` via `bwl`'s dynamic Unicode XKB keymaps (preserving FIFO order without touching the clipboard, with `zwp_text_input_v3` fallback).
- **Unoccluded per-window capture & zero-copy frame transport:** `shot <win_id>` composites directly from each window's Wayland buffer tree (root + subsurfaces + popups) with no PipeWire or desktop portals, returning `damage_seq`, BLAKE3 `pixel_hash`, and stateless `if_changed_since_seq` / `if_changed_from_hash` short-circuits. `agent.sock` also serves `SCM_RIGHTS` sparse memfd frames for zero-temp-file consumers.
- **Deterministic sync without sleeps:** Synchronize on `wait-window`, `wait-damage`, and `wait-idle` instead of arbitrary sleeps.
- **Split agent / admin sockets & human takeover:** Agent automation connects to `agent.sock` (`0600`); human control (`attach`, `human_control`, `resume`, `stop`) is restricted to `admin.sock` (`-32006` on `agent.sock`), and spawned apps receive a Wayland-only `XDG_RUNTIME_DIR` (`<session>/wayland`). Split `handoff_request` / `handoff_wait` / `handoff_cancel` keep locks safely held across MCP polling intervals while other windows keep running.
- **Live 2D infinite tiled canvas (`attach` / `record-canvas`):** `attach` and `attach --all` open a pure-Blood Wayland window inside your host compositor (`niri`, `weston`, or another `argos`) showing one or many sessions tiled on a non-overlapping 2D infinite canvas with smooth logarithmic zoom/pan (`CameraAnimator`, `--follow-handoff`, `--camera-track`) and 1:1 interactive takeover. `record-canvas` renders the same multi-session canvas headlessly to H.264 MP4 via `ffmpeg` (30 fps default, up to 60 fps with `--fps 60`) with optional `--storyboard` keyframes.
- **Isolated process spawning & session journal:** `spawn` isolates Chromium/Electron profiles (`--user-data-dir`, `--ozone-platform=wayland`, `--password-store=basic`, `--disable-gpu`), strips host desktop and IME variables, and reaps child process groups and profiles on exit. Actions and compositor events are written to `events.jsonl` for replay and script export (`export-script`).

## Exposed MCP tools

- **Session lifecycle (self-managed mode only):** `session_start`, `session_stop`
- **Connection-owned input:** `seats`, `input_lease_acquire`, `input_lease_renew`, `input_lease_batch`, `input_lease_release`, `input_lease_events`
- **Agent-WM v1 discovery, status & leases:** `hello`, `scene_graph`, `set_window_status`, `lease_acquire`, `lease_update`, `lease_commit`, `lease_abort`, `lease_events`
- **Apps & windows:** `spawn` (built-in safe profiles `chrome`, `chromium`, `foot`, `alacritty`; pass `--allow-raw-spawn` to also enable arbitrary `argv`), `windows`, `resize`, `close_window`
- **Vision & sync:** `shot` (returns PNG/WebP image block + `damage_seq`/`pixel_hash`, or `changed: false` with no image when unchanged), `damage_rects`, `wait_window`, `wait_damage`, `wait_idle`
- **Input & clipboard:** `click` (button, multi-click, modifiers), `move`, `drag`, `scroll`, `key` (chord syntax like `"ctrl+shift+t"`), `type` (optional `submit` and `redact`), `input_batch` (atomic multi-event batch with optional `expect_seq`), `clipboard_get`, `clipboard_set`
- **Human handoff:** `handoff_request`, `handoff_wait`, `handoff_cancel`

## Concurrent agent input

Start with one seat (default) or set `ARGOS_SEATS=2` before starting the daemon. All applications see the configured seats. Seat0 uses per-client spoofing, so separate clients can work concurrently. Sibling windows sharing one connection may need separate seats. Extra seats use real Wayland devices; see the [measured matrix](docs/multi-seat-matrix.md) before relying on them.

Use `argos seats` for discovery. The six RPCs below are also MCP tools. Negotiate `seats.v1` and `input_lease.v1` with `hello`. Keep one connection open: MCP does this automatically. For a terminal, run `argos lease-session` and send one JSON-RPC request with an id per stdin line. Read each reply before the next step. Replace the sample win_id and grant_id with actual values.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"seats","params":{}}
{"jsonrpc":"2.0","id":2,"method":"input_lease_acquire","params":{"win_id":7,"seat":0,"classes":["keys"],"ttl_ms":30000}}
{"jsonrpc":"2.0","id":3,"method":"input_lease_renew","params":{"grant_id":1,"ttl_ms":30000}}
{"jsonrpc":"2.0","id":4,"method":"input_lease_batch","params":{"grant_id":1,"events":[{"kind":"key","key":"a"}]}}
{"jsonrpc":"2.0","id":5,"method":"input_lease_release","params":{"grant_id":1}}
{"jsonrpc":"2.0","id":6,"method":"input_lease_events","params":{"after":0}}
```

Acquire by win_id or handle. Classes: focus, keys, text, motion, buttons, scroll, relative and gestures. Optional region is a half-open x/y/width/height rectangle in root-surface coordinates. Optional batch expect_seq checks freshness before any input. A region ignores damage outside it unless history was lost. Check applied, refused, released and held even on success: emission may stop after an applied prefix. EOF, expiry, unmap and takeover end grants and release holds. Leased typing never writes the clipboard; seat0 does not isolate application-owned selections. Ordinary input cannot override a conflicting grant. Utterance leases retain their existing semantics.

Shipping argos sets desktop_protocols: false. Core wl_data_device clipboard remains available, but primary selection is absent and wl_data_device.start_drag is refused or cancelled. Pointer-only leases cannot clear seat modifiers under bwl. Include keys with the pointer classes when the gesture must start with the lease's own modifier state.

Independent pointer drags here mean implicit grabs. With desktop protocols enabled, an active wl_data_device drag occupies the whole seat: another client's pointer batch can report refused.reason = busy. Retry after the drag ends, accounting for the applied prefix. Leased input does not replace clipboard or primary selection sources. Applications may still change their own selections.

### Multi-actor input storyboard

Run in the development shell with Python 3, foot and footclient:

    blood build -o ./argos
    python3 scripts/multi-actor-proof.py --runs 10 --out /tmp/argos-proof
    ./argos story-plan /tmp/argos-proof/run-01/live/tracks.json

Unlike the camera storyboard, `story-plan` compiles input without contacting the daemon. Its JSON array contains one track per unique actor, principal and win_id, plus seat, current surface width/height and steps. Each positive integer turn must increase within its track. Use `key` or `type` with a value, or `down`, `move` and `up` with nx and ny in [0,1]. Endpoints map to the first and last pixel. Refresh dimensions and recompile after resizing. Equal turns run concurrently; track index breaks ties in the output, not on the wire. Principals are script labels, not credentials.

Each repetition uses fresh two-seat displays for live and stalled runs. Three persistent RPC connections drive two footclient windows on one server (seats 0 and 1) and a separate foot (seat 0). The runner waits for titles, compares exact raw PTY bytes including mouse cells and button state, and requires advancing damage. In the stalled run, the separate foot is stopped before dispatch. Both siblings must finish within five seconds before it resumes and drains its own input.

Each run stores `live/` and `stalled/` tracks and original `events.jsonl` recordings. The runner checks each journal principal, lease reference and applied event against the plan. It compares `trace.json` byte for byte across repetitions, including observed contents. Timing, damage counters and the mapping to real connection principals stay in `report.json`.

## Known limitations

- **Software `wl_shm` by default; opt-in linear `zwp_linux_dmabuf_v1`:** `spawn` passes `--disable-gpu` to Chromium/Electron by default. Pass `--dmabuf-node /dev/dri/renderD128` to `argos start` to advertise `zwp_linux_dmabuf_v1` v4 with `bwl.DmabufBackend.Linear` (tested on Mesa/AMD `renderD128` with zero extra shared libraries); tiled/NVIDIA modifiers require an external GPU readback backend + `wp_linux_drm_syncobj_v1`.
- **Script export only in `argos`:** `export-script` emits TypeScript/PsychoScript automation scripts from `events.jsonl`. For in-process PsychoScript execution paired with visual grounding, see [`skybleed`](https://github.com/ribelo/skybleed).
- **Linux `x86_64` only.**

## Development & verification

```sh
nix develop --accept-flake-config -c blood check
nix develop --accept-flake-config -c blood test
nix develop --accept-flake-config -c blood lint
```

Memory-scrubbed native tests:

```sh
BLOOD_RT_SCRUB=1 BLOOD_RT_NOCACHE=1 nix develop --accept-flake-config -c blood test
```

See [demo/README.md](demo/README.md) for the multi-session collaborative demo scripts (`run_demo.ts` and `record_in_niri.ts`).

## Contributing

Pull requests are welcome — especially for GPU/dmabuf readback, broader platform and toolkit support (including X11/XWayland ergonomics, non-`x86_64` Linux, or cross-platform backends). Run `blood check`, `blood test`, memory-scrubbed tests, and `blood lint` before opening a PR.

## License

MIT. See [LICENSE](LICENSE).

# argos

[![CI](https://github.com/ribelo/argos/actions/workflows/ci.yml/badge.svg)](https://github.com/ribelo/argos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), written in [Blood](https://blood-lang.org/) on top of [`bwl`](https://github.com/ribelo/bwl).

Part of the pure-Blood Wayland desktop stack: [**`bwl`**](https://github.com/ribelo/bwl) -> **`argos`** -> [**`skybleed`**](https://github.com/ribelo/skybleed) -> **`bleed`** (planned scrollable tiling Wayland compositor).

Status: **0.0.2 experimental**. Built and tested with Blood `0.0.23` on `x86_64` Linux (164 native tests: 139 unit + 25 live, all 164 passing under `BLOOD_RT_SCRUB=1` locally, 0 lint findings). Verified live against `foot`, `Alacritty`, `google-chrome-stable`, LibreOffice Calc, GTK4 (`gtk4-demo`), and Qt6 (`kcalc`), with live `attach` tested on `niri`.

## Why

Running desktop browsers or GUI apps for AI agents on a shared X11/Wayland desktop creates focus races, occluded screenshots, clipboard collisions, and messy teardown. `argos` runs one lightweight (~3.1 MB release binary linking only `libc.so.6`, ~3.6 MB RSS, ~1 ms startup) headless Wayland compositor daemon per session:

- **Native MCP server (`argos mcp`):** Built on Blood's official `pkg/mcp` + `pkg/mcp.stdio` over stdio. Supports both self-managed sessions (`session_start`/`session_stop` with stdin-lifeline teardown and zero orphan daemons) and strict `--session <name>` attach mode over `agent.sock`.
- **Simultaneous spoofed focus:** Every mapped `xdg_toplevel` stays `ACTIVATED` with independent synthetic keyboard, pointer, and `zwp_text_input_v3` focus so multiple isolated Chrome/Electron/GTK/Qt/terminal windows accept concurrent input without fighting over focus. Negotiates `zxdg_decoration_manager_v1` (borderless SSD) and `wp_viewporter`.
- **Atomic freshness & direct FIFO typing:** `input_batch` and `--expect-seq` reject stale inputs whenever a window commits new damage since `damage_seq`; `damage-rects` and masked `wait-idle --ignore-rect` let callers (such as `skybleed`) ignore blinking carets and animated chrome. `type` sends US-ASCII and BMP Unicode directly over `wl_keyboard` via `bwl`'s dynamic Unicode XKB keymaps (preserving FIFO order without touching the clipboard, with `zwp_text_input_v3` fallback).
- **Unoccluded per-window capture & zero-copy frame transport:** `shot <win_id>` composites directly from each window's Wayland buffer tree (root + subsurfaces + popups) with no PipeWire or desktop portals, returning `damage_seq`, BLAKE3 `pixel_hash`, and stateless `if_changed_since_seq` / `if_changed_from_hash` short-circuits. `agent.sock` also serves `SCM_RIGHTS` sparse memfd frames for zero-temp-file consumers.
- **Deterministic sync without sleeps:** Synchronize on `wait-window`, `wait-damage`, and `wait-idle` instead of arbitrary sleeps.
- **Split agent / admin sockets & human takeover:** Agent automation connects to `agent.sock` (`0600`); human control (`attach`, `human_control`, `resume`, `stop`) is restricted to `admin.sock` (`-32006 Unauthorized` on `agent.sock`), and spawned apps receive a Wayland-only `XDG_RUNTIME_DIR` (`<session>/wayland`). Split `handoff_request` / `handoff_wait` / `handoff_cancel` keep locks safely held across MCP polling intervals while other windows keep running.
- **Live 2D infinite tiled canvas (`attach` / `record-canvas`):** `attach` and `attach --all` open a pure-Blood Wayland window inside your host compositor (`niri`, `weston`, or another `argos`) showing one or many sessions tiled on a non-overlapping 2D infinite canvas with smooth logarithmic zoom/pan (`CameraAnimator`, `--follow-handoff`, `--camera-track`) and 1:1 interactive takeover. `record-canvas` renders the same multi-session canvas headlessly to H.264 MP4 via `ffmpeg` (30 fps default, up to 60 fps with `--fps 60`) with optional `--storyboard` keyframes.
- **Isolated process spawning & session journal:** `spawn` isolates Chromium/Electron profiles (`--user-data-dir`, `--ozone-platform=wayland`, `--password-store=basic`, `--disable-gpu`), strips host desktop and IME variables, and reaps child process groups and profiles on exit. Actions and compositor events are written to `events.jsonl` for replay and script export (`export-script`).

## MCP quickstart

Build `argos` (see [Install / Build](#install--build)), then wire `argos mcp` into any MCP-compatible agent (Claude Code, Codex, OpenCode, Cursor, etc.):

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
argos start --session work &
# MCP server command:
argos mcp --session work
```

Exposed MCP tools:
- Session lifecycle (self-managed mode only): `session_start`, `session_stop`
- Apps & windows: `spawn` (built-in safe profiles `chrome`, `chromium`, `foot`, `alacritty`; pass `--allow-raw-spawn` to also enable arbitrary `argv`), `windows`, `resize`, `close_window`
- Vision & sync: `shot` (returns PNG/WebP image block + `damage_seq`/`pixel_hash`, or `changed: false` with no image when unchanged), `damage_rects`, `wait_window`, `wait_damage`, `wait_idle`
- Input & clipboard: `click` (button, multi-click, modifiers), `move`, `drag`, `scroll`, `key` (chord syntax like `"ctrl+shift+t"`), `type` (optional `submit` and `redact`), `input_batch` (atomic multi-event batch with optional `expect_seq`), `clipboard_get`, `clipboard_set`
- Human handoff: `handoff_request`, `handoff_wait`, `handoff_cancel`

## Install / Build

`argos` links only `libc.so.6` (zero `libwayland`, `wlroots`, `xkbcommon`, or GPU libraries).

### Without Nix (any `x86_64` Linux with Blood `0.0.23` + `clang`)

```sh
blood pkg fetch
blood build --opt 3 argos.main -o ./argos
```

### With Nix

```sh
nix develop --accept-flake-config -c blood pkg fetch
nix develop --accept-flake-config -c blood build --opt 3 argos.main -o ./argos
```

## CLI quickstart

Start a headless session, spawn an isolated app, inspect, and capture:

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
```

Stop the session cleanly (reaps all spawned child process groups and removes sockets):

```sh
./argos stop --session work
```

## Known limitations

- **Software `wl_shm` by default; opt-in linear `zwp_linux_dmabuf_v1`:** `spawn` passes `--disable-gpu` to Chromium/Electron by default. Pass `--dmabuf-node /dev/dri/renderD128` to `argos start` to advertise `zwp_linux_dmabuf_v1` v4 with `bwl.DmabufBackend.Linear` (tested on Mesa/AMD `renderD128` with zero extra shared libraries); tiled/NVIDIA modifiers require an external EGL/GLES backend + `wp_linux_drm_syncobj_v1`.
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

Pull requests are welcome — especially for GPU/dmabuf readback, broader platform and toolkit support (including X11/XWayland ergonomics, non-`x86_64` Linux, or cross-platform backends), and `bleed`-ready layout/compositing work. Run `blood check`, `blood test`, memory-scrubbed tests, and `blood lint` before opening a PR.

## License

MIT. See [LICENSE](LICENSE).

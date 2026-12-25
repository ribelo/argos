# argos

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), written in [Blood](https://blood-lang.org/) on top of [`bwl`](https://github.com/ribelo/bwl).

Status: **0.0.2 experimental**. Built and tested with Blood `0.0.23` on x86_64 Linux. Verified live against `foot`, `Alacritty`, `google-chrome-stable`, GTK4 (`gtk4-demo`), and Qt6 (`kcalc`), with live `attach` tested on `niri`.

## Why

Running desktop browsers or GUI apps for AI agents on a shared X11/Wayland desktop creates focus races, occluded screenshots, clipboard collisions, and messy teardown. `argos` runs one tiny (~2.8 MB binary linking only `libc.so.6`, ~3.6 MB RSS, ~1 ms startup) headless Wayland compositor daemon per session:

- **Native MCP server (`argos mcp`):** Built on Blood's official `pkg/mcp` + `pkg/mcp.stdio` over stdio. Supports both self-managed sessions (`session_start`/`session_stop` with stdin-lifeline teardown and zero orphan daemons) and strict `--session <name>` attach mode over `agent.sock`.
- **Simultaneous spoofed focus:** Every mapped `xdg_toplevel` stays `ACTIVATED` with independent synthetic keyboard, pointer, and `zwp_text_input_v3` focus so multiple isolated Chrome/GTK/Qt/terminal windows accept concurrent input without fighting over focus. Negotiates `zxdg_decoration_manager_v1` (borderless SSD) and `wp_viewporter`.
- **Unoccluded per-window capture:** `shot <win_id>` composites directly from each window's Wayland buffer tree (root + subsurfaces + popups) with no PipeWire or desktop portals, returning `damage_seq`, a BLAKE3 `pixel_hash`, and stateless `if_changed_since_seq` / `if_changed_from_hash` short-circuits so agents skip redundant vision passes.
- **Deterministic sync without sleeps:** Wait on `wait_window`, `wait_damage`, and `wait_idle` instead of arbitrary sleeps.
- **Split agent / admin sockets & human takeover:** Agent automation connects to `agent.sock`; human control (`attach`, `human_control`, `resume`, `shutdown`) is restricted to `admin.sock` (`-32006 Unauthorized` on `agent.sock`), and spawned apps receive a Wayland-only `XDG_RUNTIME_DIR` (`<session>/wayland`). Split `handoff_request` / `handoff_wait` / `handoff_cancel` keep locks safely held across MCP polling intervals while other windows keep running.
- **Live 2D infinite tiled canvas viewer (`attach` / `attach --all`):** Opens a pure-Blood Wayland window inside your host compositor (`niri`, `weston`, or another `argos`) showing one or many sessions tiled on a non-overlapping 2D infinite canvas with smooth logarithmic zoom/pan (`CameraAnimator`, `--follow-handoff`, `--camera-track`), `SCM_RIGHTS` sparse memfd frame transport (zero tmpfs frame files), and 1:1 interactive takeover. Detaching never kills the background sessions.
- **Isolated process spawning & session journal:** `spawn` isolates Chromium/Electron profiles (`--user-data-dir`, `--ozone-platform=wayland`, `--password-store=basic`, `--disable-gpu`), strips host desktop and IME variables, and reaps child process groups and profiles on exit. Actions and compositor events are written to `events.jsonl` for replay and script export.

## MCP quickstart

Build `argos` (see [Install / Build](#install--build)), then wire `argos mcp` into any MCP-compatible agent (Claude Code, Codex, Cursor, etc.):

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
- Vision & sync: `shot` (returns PNG/WebP image block + `damage_seq`/`pixel_hash`, or `changed: false` with no image when unchanged), `wait_window`, `wait_damage`, `wait_idle`
- Input & clipboard: `click` (button, multi-click, modifiers), `move`, `drag`, `scroll`, `key` (chord syntax like `"ctrl+shift+t"`), `type` (optional `submit` and `redact`), `clipboard_get`, `clipboard_set`
- Human handoff: `handoff_request`, `handoff_wait`, `handoff_cancel`

## Install / Build

`argos` links only `libc.so.6` (zero `libwayland`, `wlroots`, `xkbcommon`, or GPU libraries).

### Without Nix (any x86_64 Linux with Blood `0.0.23` + `clang`)

```sh
blood build --release --opt 3 argos.main -o ./argos
```

### With Nix

```sh
nix develop --accept-flake-config -c blood build --release --opt 3 argos.main -o ./argos
```

## CLI quickstart

Start a headless session, spawn an isolated app, inspect, and capture:

```sh
./argos start --session work &
./argos spawn --session work -- google-chrome-stable https://example.com
./argos wait-window --session work --timeout-ms 15000
./argos windows --session work
./argos shot --session work 1 --out shot.png
./argos click --session work 1 320 240
./argos type --session work 1 "hello world"
./argos wait-damage --session work 1 --since-seq 1
./argos resize --session work 1 1024 768
./argos close --session work 1
```

Attach live from your host Wayland desktop (single session or multi-session aggregator):

```sh
./argos attach --session work
./argos attach --all --follow-handoff
```

Stop the session cleanly (reaps all spawned child process groups and removes sockets):

```sh
./argos stop --session work
```

## Known limitations

- **Software `wl_shm` by default; opt-in linear `zwp_linux_dmabuf_v1`:** `spawn` passes `--disable-gpu` to Chromium/Electron by default. Pass `--dmabuf-node /dev/dri/renderD128` to `argos start` to advertise `zwp_linux_dmabuf_v1` v4 with `bwl.DmabufBackend.Linear` (tested on Mesa/AMD `renderD128` with zero extra shared libraries); tiled/NVIDIA modifiers require an external EGL/GLES backend + `wp_linux_drm_syncobj_v1`.
- **Script export only:** `export-script` emits JavaScript/PsychoScript automation scripts from `events.jsonl`, but an embedded PsychoScript runtime is not bundled yet.
- **Linux x86_64 only.**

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

## License

MIT. See [LICENSE](LICENSE).

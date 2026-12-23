# argos

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), written in [Blood](https://blood-lang.org/) on top of [`bwl`](../bwl).

Status: **0.0.1 experimental**. Built and tested with Blood `0.0.19` on x86_64 Linux (`foot` and `google-chrome-stable --ozone-platform=wayland --disable-gpu`, live `attach` tested on `niri`).

## Why

Running desktop browsers or GUI apps for AI agents on a shared X11/Wayland desktop creates focus races, occluded screenshots, clipboard collisions, and messy teardown. `argos` runs one tiny (~3.6 MB RSS, ~1 ms startup) headless Wayland compositor daemon per session:

- **Simultaneous spoofed focus:** Every mapped `xdg_toplevel` stays `ACTIVATED` with independent synthetic keyboard, pointer, and `zwp_text_input_v3` focus so multiple isolated Chrome/GTK/terminal windows accept concurrent input without fighting over focus.
- **Unoccluded per-window capture:** `shot <win_id>` composites directly from each window's Wayland buffer tree (root + subsurfaces + popups) with no PipeWire or desktop portals, returning `damage_seq` and a pixel hash so agents skip redundant vision passes.
- **Deterministic sync without sleeps:** Wait on `wait_window`, `wait_damage`, and `wait_idle` instead of arbitrary sleeps.
- **Split agent / admin sockets & human takeover:** Agent automation connects to `agent.sock`; human control (`attach`, `human_control`, `resume`, `shutdown`) is restricted to `admin.sock` (`-32006 Unauthorized` on `agent.sock`). While a human holds takeover or an agent awaits `handoff`, conflicting agent input returns `-32002 HumanControlLocked` while other windows keep running.
- **Live 2D infinite tiled canvas viewer (`attach` / `attach --all`):** Opens a pure-Blood Wayland window inside your host compositor (`niri`, `weston`, or another `argos`) showing one or many sessions tiled on a non-overlapping 2D infinite canvas with smooth logarithmic zoom/pan (`CameraAnimator`, `--follow-handoff`, `--camera-track`) and 1:1 interactive takeover. Detaching never kills the background sessions.
- **Isolated process spawning & session journal:** `spawn` isolates browser profiles (`--user-data-dir`, `--ozone-platform=wayland`, `--password-store=basic`, `--disable-gpu`) and cleans up child process groups and profiles on exit. Actions and compositor events are written to `events.jsonl` for replay and script export.

## Quick start

Enter the Nix devShell and build an optimized native binary:

```sh
nix develop --accept-flake-config -c blood build --release --opt 3 argos.main -o ./argos
```

Start a headless session, spawn an isolated app, inspect, and capture:

```sh
./argos start work &
./argos spawn --session work -- google-chrome-stable https://example.com
./argos wait-window --session work --timeout-ms 15000
./argos windows --session work
./argos shot --session work 1 --out shot.png
./argos click --session work 1 320 240
./argos type --session work 1 "hello world"
./argos wait-damage --session work 1 --since-seq 1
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

- **Software `wl_shm` only:** Chrome/Chromium runs with `--disable-gpu`. No `dmabuf`/Vulkan GPU acceleration yet.
- **Viewer frame transport:** `viewer_frame` currently writes raw RGBA frames to runtime tmpfs files rather than zero-copy `SCM_RIGHTS` memfds. Performance is ~30 fps across 8-10 live Chrome windows at 1080p; zero-copy transport is planned next.
- **Script export only:** `export-script` emits JavaScript/PsychoScript automation scripts from `events.jsonl`, but an embedded PsychoScript runtime is not bundled yet.
- **Local `bwl` dependency:** `package.blood` currently points to the sibling `bwl` git repository (`file:///...`); update `source` in `package.blood` when fetching `bwl` from a remote URL.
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

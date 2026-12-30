# argos

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), built in Blood on top of `bwl`.

## Dev environment & verification

```sh
nix develop --accept-flake-config -c blood check
nix develop --accept-flake-config -c blood test
nix develop --accept-flake-config -c blood lint
```

Run memory-scrubbed native tests before finishing a milestone:

```sh
BLOOD_RT_SCRUB=1 BLOOD_RT_NOCACHE=1 nix develop --accept-flake-config -c blood test
```

## Core invariants

### 1. Reusable foundation for `bleed`
- `bwl` owns Wayland wire transport, protocol bindings, surface/shm/seat state machines, and software/GPU compositing.
- `argos` keeps its spatial canvas layout, focus policy, and god-mode agent JSON-RPC control strictly separated behind Blood `service` boundaries so a future `bleed` (niri-style scrollable tiling compositor) reuses the canvas/strip layout, scene graph, and `bwl` core without rewriting.

### 2. 2D infinite non-overlapping tiled canvas
- Every mapped window occupies a unique, non-overlapping logical rectangle at its own virtual size on a **2D infinite tiled canvas** (no window ever occludes another; X and Y axes pan freely, mapping naturally to columns and workspaces/rows for future `bleed`).
- From an agent's perspective, window placement and viewport camera are irrelevant: every capture and input command targets a stable `win_id` in window-local coordinates.
- From a human viewer's perspective (`attach`), the 2D infinite canvas provides a live pan-and-zoom overview in both axes of all agent windows tiled cleanly, plus 1:1 zoom into any window for interactive takeover.

### 3. Focus spoofing and rendering liveness
- Under `argos`'s default `PerClientSpoofed` focus policy, every mapped `xdg_toplevel` stays permanently `ACTIVATED`, and each client receives independent synthetic `wl_keyboard.enter`, `zwp_text_input_v3.enter`, and `wl_pointer.enter` state on the advertised `wl_seat` so multiple Chrome/Electron/GTK/Qt windows believe they are simultaneously focused and accept concurrent input.
- Every mapped window receives paced synthetic `wl_surface.frame` callbacks so Chromium/Blink/Electron never throttle rendering or freeze timers while running headless.

### 4. Direct per-window input
- Agents can send keyboard events, key chords, UTF-8 text (direct `wl_keyboard` key taps for US-ASCII and BMP Unicode via dynamic `bwl` XKB keymaps without touching the clipboard, falling back to `zwp_text_input_v3` `commit_string` for single-line non-keyable/emoji text and whole-text clipboard+paste otherwise), pointer motion, clicks, drags, and scroll directly to any `win_id` without shifting focus away from or disturbing other windows.
- Popup and subsurface hit-testing resolves cleanly in the parent window's coordinate space so dropdowns (`<select>`), context menus, and tooltips are clickable.

### 5. Unoccluded per-window capture
- `shot <win_id>` captures directly from the window's committed buffer tree (root surface, ordered `wl_subsurface`s, and active `xdg_popup`s), never occluded by other windows and without PipeWire or desktop portals.
- Transient child dialogs (`xdg_toplevel.set_parent`) are linked to their parent `win_id` in `windows` metadata.
- `shot` returns frame metadata (`damage_seq`, pixel hash / dirty bounds) alongside PNG/WebP output so agents can skip redundant vision passes on unchanged frames.

### 6. Synchronization without sleeps
- Every `wl_surface.commit` with damage or a new buffer increments a monotonic per-window `damage_seq`.
- Agents synchronize deterministically via `wait_damage <win_id>`, `wait_idle <win_id>` (no damage for a quiet window), and `wait_window` (wait for a newly spawned app matching `app_id`/`title` to map) rather than blind sleeps.

### 7. Unconditional, session-isolated clipboard
- `clipboard_get` and `clipboard_set` succeed at any time regardless of window focus (ignoring standard Wayland focus gating), while remaining strictly isolated from the host compositor (`niri`) and all other `argos` sessions.

### 8. Per-session isolation and clean teardown
- One lightweight `argos` daemon runs per agent session (`$XDG_RUNTIME_DIR/argos/<session>/`), owning a dedicated `WAYLAND_DISPLAY`, `wl_seat`, JSON-RPC control socket, and `dbus-run-session`.
- `spawn` enforces per-session browser isolation (`--user-data-dir`, `--ozone-platform=wayland`, `--password-store=basic`, plus `--disable-gpu` in Phase 1 `wl_shm` mode) so Chrome/Electron instances never connect to host Chrome via `SingletonSocket` or escape into host `niri`.
- Stopping a session cleanly terminates its entire child process group/cgroup and removes its runtime sockets.

### 9. Live preview and human takeover (`attach` / `detach`)
- `attach` opens a viewer window inside the host compositor (`niri`) showing the session's infinite tiled canvas or a single target window and forwarding human keyboard/pointer input.
- While a human holds takeover control on a window (`human_control = true`), conflicting agent input on that window is explicitly blocked or queued until the human releases control or detaches.
- Closing or detaching the viewer never terminates the background `argos` daemon or any running apps inside the session.

### 10. Deterministic recording and replay
- Every control action entering `argos` (from agent JSON-RPC, PsychoScript programs, or human input during `attach`) and every observable compositor event (`window_mapped`, `window_unmapped`, `title_changed`, `damage_seq`, `shot` pixel hash and optional content-addressed keyframes) is appended to a structured session journal (`events.jsonl`).
- Agent-WM calls that change session state (`set_window_status`, `lease_acquire`, `lease_commit`, `lease_abort`) are appended as events under the caller's actor, because lease ids mean nothing to another run: replay skips them and script export comments them. The text of a lease is appended as a `type` action once it reached the window. `lease_update` is not recorded: it only streams a transient preview and renews the lease.
- Input leases belong to the agent connection, not its reused fd. Keep PerClientSpoofed with one seat by default. Extra seats are static at startup (ARGOS_SEATS); validate device bindings and test stock clients with scripts/multi-seat.sh. Run scripts/lease-wire.py for isolation and cleanup.
- Record input_lease_acquire as a logical target with its record sequence as lease_ref. Never store a live grant_id in an action. Record only the applied batch prefix and compensating releases, respecting redaction. Explicit release is an action; other ends are input_lease_ended events. Replay and export resolve fresh grants and release at recorded ends, not wall-clock deadlines. Do not replay renewals or stale expect_seq values.
- Any recorded journal can be replayed deterministically against `argos` (synchronizing on `wait_window`, `wait_damage`, and `wait_idle`, never blind sleeps) for regression tests or repeatable desktop automation.

### 11. Confined PsychoScript automation
- `argos` supports running confined, resumable [PsychoScript](https://github.com/anomalyco/psychoscript) automation programs exposing only `argos.*` host tools (windows, input, capture, clipboard, sync waits, takeover) with zero ambient OS access.
- Every PsychoScript host call flows through the same JSON-RPC contract, human takeover gate, and session journal, enabling suspend-to-bytes on human takeover (`attach`) followed by exact resume after detach, as well as exporting recorded sessions into editable PsychoScript scripts.

## Engineering workflow

- **Contract-first development:** Vlad or `openai/gpt-6.3-astra` (`high` effort) authors all public contracts (structs, enums, `service`/effect boundaries, and invariants) before delegating implementation, glue code, and tests to auto-routed Subagents.
- **Explicit visibility, zero shims:** Keep `pub`/`priv` explicit, zero `unsafe` in `argos`, and zero backward-compatibility shims or dead code.
- **End-to-end proof:** Every milestone must be verified against real Wayland clients (`foot` and `google-chrome-stable --ozone-platform=wayland --disable-gpu`).

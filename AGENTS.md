# argos

Headless, window-centric virtual Wayland window manager for AI agents ("tmux for Wayland desktops"), built in Blood on top of `bwl`.

## Dev environment & verification

```sh
nix develop --accept-flake-config -c blood test
nix develop --accept-flake-config -c blood check
nix develop --accept-flake-config -c blood lint
```

## Architecture rules

- One isolated daemon per agent: dedicated `WAYLAND_DISPLAY`, `wl_seat`, JSON-RPC control socket, `dbus-run-session`, and per-agent browser `--user-data-dir`.
- Window-centric and headless-first: no tiling/layout required in v1; every window stays activated with synthetic `wl_surface.frame` callbacks and direct unoccluded `shot`, `type` (`zwp_text_input_v3` + clipboard fallback), `key`, `click`, `scroll`, `wait_damage`, and `clipboard_get`/`set`.
- Prove every milestone end to end against real Wayland clients (`foot` and `google-chrome-stable --ozone-platform=wayland --disable-gpu`).
- No backward-compatibility shims; keep `pub`/`priv` explicit.

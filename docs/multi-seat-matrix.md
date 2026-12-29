# Real-seat support on heisenbug, 2026-12-29

Keep PerClientSpoofed as the default for distinct connections, especially Chrome. Use real seats for the combinations marked supported. Spoofing per client cannot isolate sibling windows sharing one connection: serialize conflicting operations there or split clients. These are app/version observations, not toolkit-wide guarantees.

| Stock app / launch | bwl client IDs | bound globals | A/b received | overlapping drag 0/1 | real-seat verdict |
|---|---|---|---|---|---|
| foot 1.28.0 x2 | 1,2 | both v8 | 60/60 | yes/yes | supported |
| foot --server + two footclient | 1,1 | both v8 | 60/60 | yes/yes | supported |
| GTK Mousepad 0.7.0 --disable-server | 1,2 | both v5 | 60/60 | 12/12 chars replaced | supported |
| Mousepad --opening-mode=window | 1,1 | both v5 | 60/60 | 0/4 replaced | keyboard only, concurrent drag unsupported |
| Qt6 FeatherPad 1.6.4 --standalone | 1,2 | both v9 | 60/60 | 16/15 replaced | supported |
| FeatherPad --win | 1,1 | both v9 | 0/60 | 0/15 replaced | unsupported |
| Chrome 157.0.8103.78 two profiles | 1,3 | primary v9 | 60/0 | yes/no | unsupported |
| Chrome --new-window one profile | 1,1 | primary v9 | 60/0 | yes/no | unsupported |

Both = global 5 seat0 and 256 seat1. Chrome's window path bound only 5; auxiliary v5 bindings to both appeared in the same process log but only seat0 got a keyboard enter. No keyboard leave during measurement or wrong-window text observed. Missing output is not success: FeatherPad siblings got both keyboard enters but only the second file showed edits; saved files cannot distinguish lost input from failed save. Mousepad siblings received both button streams but only one selection survived. No claim about the cause inside a toolkit.

Each row uses one fresh display and one World. ARGOS_SEAT_PROBE=1 selects SingleActive and adds seat1. Only the admin socket exposes seat_probe in this mode. It sends raw root-surface input and returns the owning bwl client ID, checked for equality/inequality rather than inferred from PID. Normal input APIs are not seat-aware. Each run holds Shift on seat0 across 60 alternating pairs of a and b taps (120 operations per row, 0 observed wrong destinations, 480/480 exact across four fully supported rows). After release both pointers press before either releases. Readback: raw PTY text and SGR button-motion-release, Ctrl+S documents with prefilled zeros and z/x selection replacement, or a local textarea reporting value and down/move/up in its title. Selection length depends on font and geometry. The script reports observations, not a pass exit code for toolkit support.

From argos base 72cc908 plus this change, bwl adc0c26, Blood 0.0.26, with Python 3, dbus-run-session, foot, footclient and google-chrome-stable on PATH:

    TMPDIR=/tmp BLOOD_TOOLCHAIN=local nix develop --accept-flake-config -c blood build
    nix shell --inputs-from . nixpkgs#mousepad nixpkgs#featherpad -c bash scripts/multi-seat.sh > matrix.log
    grep '^RESULT' matrix.log

The log includes client-side WAYLAND_DEBUG binding, name, keyboard focus and pointer button records. See docs/multi-seat-trace.txt for the measured run.

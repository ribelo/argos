# Input leases on heisenbug, 2026-12-30

Use seat0 for independent clients, including Chrome profiles. For windows sharing a client, use separate seats only after testing the app. A successful bind is not evidence that the toolkit consumes every event.

Each cell is **A/b counts out of 60 each; drag success left/right**. A dash means no pair was admitted. These are observations from one run per cell, not toolkit-wide guarantees.

| Application | seat0, distinct clients | seats 0+1, separate | seats 0+1, shared |
|---|---|---|---|
| foot | 60/60; yes/yes | 60/60; yes/yes | 60/60; yes/yes |
| Mousepad | 60/60; yes/yes | 60/60; yes/yes | 60/60; no/yes |
| FeatherPad | 60/60; yes/yes | 60/60; yes/yes | 0/60; no/yes |
| Chrome | 60/60; yes/yes | — NotBound | — NotBound |

All four single-seat pairs received exact strings (480/480 taps) with zero wrong-target letters. Chrome lacked both keyboard and pointer on seat1, so acquisition failed with -32012 before typing. No admitted pair showed a wrong-target letter. Editor readback measures saved files: missing output does not distinguish an ignored key from a failed save.

Shipping argos sets desktop_protocols: false. Core wl_data_device clipboard remains available, but primary selection is absent and wl_data_device.start_drag is refused or cancelled. Pointer-only leases cannot clear seat modifiers under bwl. Include keys with the pointer classes when the gesture must start with the lease's own modifier state.

Independent pointer drags here mean implicit grabs. With desktop protocols enabled, an active wl_data_device drag occupies the whole seat: another client's pointer batch can report refused.reason = busy. Retry after the drag ends, accounting for the applied prefix. Leased input does not replace clipboard or primary selection sources. Applications may still change their own selections.

## Method

One fresh World per run, PerClientSpoofed throughout. Two persistent agent sockets discover seats and acquire keys, focus, motion and buttons. One holds Shift throughout 60 alternating pairs of a/b taps. Both pointers press before either releases. Readback uses raw PTY text and SGR button-motion-release, Ctrl+S documents with prefilled zeros and z/x selection replacement, or a local textarea reporting value and down/move/up in its title. Chrome uses Wayland, disabled GPU and temporary profiles. Shared launches use footclient, Mousepad opening-mode=window, FeatherPad --win or Chrome --new-window in one profile. These labels describe launch modes, not a private compositor client-ID query.

From argos 064221a plus the probe removal, with Python 3, dbus-run-session, foot, footclient and google-chrome-stable on PATH:

    nix develop --accept-flake-config -c env TMPDIR=/tmp BLOOD_TOOLCHAIN=local blood build
    python3 scripts/lease-wire.py
    nix shell --inputs-from . nixpkgs#mousepad nixpkgs#featherpad -c bash scripts/multi-seat.sh > matrix.log
    grep '^RESULT' matrix.log

The matrix reports unsupported rows rather than failing on them. The separate wire test asserts normalized keyboard and pointer traces against sequential execution in both interleavings. It uses two raw Wayland clients, not toolkit logs. The earlier multi-seat-trace.txt is historical and does not describe this run.

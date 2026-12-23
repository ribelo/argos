# argos demo: BLOOD ARENA

Eight isolated Chromes across four argos sessions each write `BLOOD` in their own cursor color on one shared local
whiteboard (a 3x5 mosaic of slots). Starting from a tight close-up on a single agent, the camera pulls smoothly back
to reveal all eight Chromes and two live terminals writing simultaneously, followed by a human takeover (`-32002`)
and a live `kill -9` session isolation drop.

    bun demo/run_demo.ts --argos-bin PATH/TO/argos --out argos-prezi-demo.mp4

This films it headless with `argos record-canvas` as a 27 second MP4, writes one still for each act beside it, then
stops every process it started. `--help` lists the options.

`record_in_niri.ts` films `argos attach --all` live in the real niri desktop for 56 seconds, on an empty workspace.
It writes the MP4 and six stills. `--dry-run` checks the choreography and leaves niri alone:

    bun demo/record_in_niri.ts --argos-bin PATH/TO/argos --out argos-in-niri-raw.mp4

| Seconds | Act |
| --- | --- |
| 0-11 | tight close-up on Agent-1 alone writing crimson `BLOOD` |
| 11-24 | slow continuous pull-back as seven more Chromes and two terminals join, each writing `BLOOD` in its own color |
| 24-35 | Agent-3 takes the center slot; `--follow-handoff` glides 1:1 into Agent-3, agent input fails with `-32002`, operator approves and resumes |
| 35-44 | `kill -9` ends `demo-1` (Row 1 goes dead-grey); the six surviving Chromes keep writing colorful `BLOOD`s uninterrupted |
| 44-56 | the viewer maximizes in niri, dives to 1.25x on a live Chrome, then pulls smoothly back to reveal the full wall |

It needs an argos built with `attach --all --follow-handoff --camera-track`. The shared choreography is in `arena.ts`.

The whiteboard also runs alone. It prints its address, and each browser window is one peer:

    PORT=8080 bun demo/whiteboard_server.ts
    # http://127.0.0.1:8080/?user=Ada&color=%23a7c080          add &gate=1 for the operator gate
    bun demo/whiteboard_server.ts watch http://127.0.0.1:8080   # live statistics in a terminal

Drag to draw. Keys: `p` pen, `a` arrow, `b` box; after a box, type its label and press Enter. `r` picks Blood's
crimson, `o` your own color. A POST of `{"user": "Ada"}` to `/gate-request` puts the gate up while the page runs.

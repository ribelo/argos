# argos demo: BLOOD ARENA

Eight isolated Chromes in four argos sessions fight with strokes over one shared local whiteboard. Where a stroke
hits a rival's, the board splashes. An operator takes the rogue among them over, passes its gate and gives it back.

    bun demo/run_demo.ts --argos-bin PATH/TO/argos --out argos-prezi-demo.mp4

This films it headless with `argos record-canvas` as a 22 second MP4, writes one still for each act beside it, then
stops every process it started. `--help` lists the options.

`record_in_niri.ts` films `argos attach --all` live in the real niri desktop for 56 seconds, on an empty workspace.
It writes the MP4 and six stills. `--dry-run` checks the choreography and leaves niri alone:

    bun demo/record_in_niri.ts --argos-bin PATH/TO/argos --out argos-in-niri-raw.mp4

| Seconds | Act |
| --- | --- |
| 0-11 | Agent-1 alone draws the Blood logo in peace |
| 11-24 | seven rivals and two terminals open live, and the turf war begins |
| 24-35 | Agent-3 goes for the drop; the camera follows its handoff, its blows fail with -32002, and after the approval it draws for Blood |
| 35-44 | `kill -9` ends `demo-1`; the six survivors celebrate in crimson and write the logo anew |
| 44-56 | the viewer fills the screen, and its camera zooms into Agent-4, pans to the statistics and zooms out |

It needs an argos with `attach --all --follow-handoff --camera-track`. The strokes of both films are in `arena.ts`.

The whiteboard also runs alone. It prints its address, and each browser window is one peer:

    PORT=8080 bun demo/whiteboard_server.ts
    # http://127.0.0.1:8080/?user=Ada&color=%23a7c080          add &gate=1 for the operator gate
    bun demo/whiteboard_server.ts watch http://127.0.0.1:8080   # live statistics in a terminal

Drag to draw. Keys: `p` pen, `a` arrow, `b` box; after a box, type its label and press Enter. `r` picks Blood's
crimson, `o` your own color. A POST of `{"user": "Ada"}` to `/gate-request` puts the gate up while the page runs.

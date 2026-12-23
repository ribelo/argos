# argos demo

Eight isolated Chromes in four argos sessions draw one diagram on a shared local whiteboard. An operator
takes one window over, passes its gate and gives it back. argos records it all as a 22 second MP4.

    bun demo/run_demo.ts --argos-bin PATH/TO/argos --out argos-prezi-demo.mp4

This writes the MP4 and one still for each act beside it, then stops every process it started.
`--help` lists the options.

The whiteboard also runs alone. It prints its address, and each browser window is one peer:

    PORT=8080 bun demo/whiteboard_server.ts
    # http://127.0.0.1:8080/?user=Ada&color=%23a7c080          add &gate=1 for the operator gate
    bun demo/whiteboard_server.ts watch http://127.0.0.1:8080   # live statistics in a terminal

Drag to draw. Keys: `p` pen, `a` arrow, `b` box; after a box, type its label and press Enter.

`record_in_niri.ts` films `argos attach --all` live in the real niri desktop for 26 seconds, on an empty workspace:

    bun demo/record_in_niri.ts --argos-bin PATH/TO/argos --out argos-in-niri-raw.mp4   # --dry-run leaves niri alone

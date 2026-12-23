/**
 * The four-act argos demo: isolated Chromes in several argos sessions draw one diagram together on a
 * local whiteboard, an operator takes one of them over, and argos records the canvas to an MP4.
 *
 * Everything on the board is drawn by real pointer and key input sent through argos.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BOARD, BoardMirror, GATE, followBoard, type Point, type StrokeKind } from "./whiteboard_server.ts";

const USAGE = `usage: bun run_demo.ts [options]

  --argos-bin PATH         argos binary (default: argos on PATH)
  --out PATH               MP4 to write (default: ./argos-prezi-demo.mp4); four stills go beside it
  --sessions N             argos sessions (default: 4)
  --chromes-per-session M  Chromes in each session (default: 2)
  --no-with-terminals      leave out the two foot terminals with live board statistics
  --help                   print this text

Needs google-chrome-stable, foot, dbus-run-session, ffmpeg and ffprobe on PATH.
`;

const FPS = 30;
const FRAME = { w: 1920, h: 1080 };
const DURATION_MS = 22_000;
/** Vertical distance between two sessions on the recorded canvas; argos uses the same. */
const ROW_GAP = 64;
const GATED = "Agent-3";
const COLORS = ["#a7c080", "#7fbbb3", "#dbbc7f", "#d699b6", "#e67e80", "#83c092", "#d3c6aa", "#a39ddb"];
/** When in the recording each still is taken: one for each act. */
const STILLS_MS = [3_900, 9_200, 12_050, 21_500];
const HUMAN_CONTROL_LOCKED = -32002;

interface Options {
  argos: string;
  out: string;
  sessions: number;
  chromesPerSession: number;
  terminals: boolean;
}

function parseOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    allowNegative: true,
    options: {
      "argos-bin": { type: "string", default: "argos" },
      out: { type: "string", default: "./argos-prezi-demo.mp4" },
      sessions: { type: "string", default: "4" },
      "chromes-per-session": { type: "string", default: "2" },
      "with-terminals": { type: "boolean", default: true },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const count = (name: "sessions" | "chromes-per-session") => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
    return value;
  };
  const sessions = count("sessions");
  const chromesPerSession = count("chromes-per-session");
  if (sessions * chromesPerSession < 3) throw new Error(`the demo hands over ${GATED}, so it needs at least 3 Chromes`);
  const argos = Bun.which(values["argos-bin"]!) ?? resolve(values["argos-bin"]!);
  if (!existsSync(argos)) throw new Error(`no argos binary at '${values["argos-bin"]}'`);
  return { argos, out: resolve(values.out!), sessions, chromesPerSession, terminals: values["with-terminals"]! };
}

const log = (text: string) => console.error(`demo: ${text}`);

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(detail);
}

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: Timer;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: nothing after ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// --- argos ---------------------------------------------------------------------------------------

interface WindowInfo {
  win_id: number;
  title: string;
  width: number;
  height: number;
  canvas_x: number;
  canvas_y: number;
  human_control: boolean;
}

/** One JSON-RPC connection to a session's socket. The command line would be too slow for pointer motion. */
class Rpc {
  #socket: Socket;
  #calls = new Map<number, PromiseWithResolvers<any>>();
  #lastId = 0;

  private constructor(socket: Socket) {
    this.#socket = socket;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const { id, result, error } = JSON.parse(line);
        const call = this.#calls.get(id)!;
        this.#calls.delete(id);
        if (error) call.reject(new Error(`argos ${error.code}: ${error.message}`));
        else call.resolve(result);
      }
    });
    socket.on("close", () => {
      for (const call of this.#calls.values()) call.reject(new Error("argos closed the connection"));
      this.#calls.clear();
    });
    socket.on("error", () => {}); // "close" follows and fails the calls
  }

  static async open(path: string): Promise<Rpc> {
    const socket = connect(path);
    await new Promise<void>((done, fail) => socket.once("connect", done).once("error", fail));
    return new Rpc(socket);
  }

  call(method: string, params: object = {}): Promise<any> {
    const id = ++this.#lastId;
    const call = Promise.withResolvers<any>();
    this.#calls.set(id, call);
    this.#socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return call.promise;
  }

  close(): void {
    this.#socket.end();
  }
}

class Session {
  daemon!: Bun.Subprocess;
  rpc!: Rpc;

  constructor(readonly argos: string, readonly name: string, readonly runDir: string) {}

  socket(kind: "agent" | "admin"): string {
    return join(this.runDir, this.name, `${kind}.sock`);
  }

  /** Starts the daemon, which prints one line once it accepts connections. */
  async start(): Promise<void> {
    const daemon = Bun.spawn([this.argos, "start", "--session", this.name, "--runtime-dir", this.runDir], {
      stdout: "pipe",
      stderr: "inherit",
    });
    this.daemon = daemon;
    const banner = await within(10_000, `start ${this.name}`, daemon.stdout.getReader().read());
    check(!banner.done, `the daemon of ${this.name} did not start`);
    this.rpc = await Rpc.open(this.socket("agent"));
  }

  /** Runs one argos command and returns its JSON-RPC reply. */
  async cli(kind: "agent" | "admin", ...args: string[]): Promise<{ result?: any; error?: { code: number; message: string } }> {
    const run = Bun.spawn([this.argos, "--socket", this.socket(kind), ...args], { stdout: "pipe", stderr: "inherit" });
    const text = await new Response(run.stdout).text();
    check(text !== "", `argos ${args[0]} on ${this.name} failed with status ${await run.exited}`);
    return JSON.parse(text);
  }

  async run(...args: string[]): Promise<any> {
    const { result, error } = await this.cli("agent", ...args);
    check(!error, `argos ${args.join(" ")} on ${this.name}: ${error?.code} ${error?.message}`);
    return result;
  }

  waitWindow(title: string): Promise<WindowInfo> {
    return this.run("wait-window", "--title", title, "--timeout-ms", "30000");
  }

  async stop(): Promise<void> {
    this.rpc?.close();
    if (!this.daemon) return;
    if (this.daemon.exitCode === null) await this.cli("admin", "stop").catch(() => {});
    await within(10_000, `stop ${this.name}`, this.daemon.exited).catch(() => this.daemon.kill("SIGKILL"));
  }
}

// --- the board as the driver sees it ---------------------------------------------------------------

class Observer {
  readonly board = new BoardMirror();
  #waiters = new Set<() => void>();

  constructor(url: string, onEnd: (error: Error) => void) {
    void (async () => {
      for await (const message of followBoard(url)) {
        this.board.apply(message);
        for (const wake of this.#waiters) wake();
      }
      throw new Error("the whiteboard ended its event stream");
    })().catch(onEnd);
  }

  /** Waits until `ready` returns a value for the board, looking again after every event. */
  until<T>(what: string, ready: (board: BoardMirror) => T | undefined | false | null): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<T>();
    const look = () => {
      const value = ready(this.board);
      if (value) resolve(value);
    };
    this.#waiters.add(look);
    look();
    return within(20_000, what, promise).finally(() => this.#waiters.delete(look));
  }
}

// --- choreography --------------------------------------------------------------------------------

interface Job {
  /** Number of the agent that does it, from 1. */
  agent: number;
  /** Earliest start on the recording's clock. */
  at: number;
  ms: number;
  kind: StrokeKind;
  path: Point[];
  label?: string;
}

const box = (agent: number, at: number, ms: number, label: string, from: Point, to: Point): Job =>
  ({ agent, at, ms, kind: "box", path: [from, to], label });
const arrow = (agent: number, at: number, from: Point, to: Point): Job =>
  ({ agent, at, ms: 550, kind: "arrow", path: [from, to] });
/** A hand-drawn wave of `turns` periods along the horizontal line from `x0` to `x1`. */
const wave = (agent: number, at: number, ms: number, x0: number, x1: number, y: number, height: number, turns: number): Job => {
  const path = Array.from({ length: 61 }, (_, i): Point => [
    x0 + ((x1 - x0) * i) / 60,
    y + height * Math.sin((i / 60) * turns * 2 * Math.PI),
  ]);
  return { agent, at, ms, kind: "pen", path };
};

/** The diagram bwl -> argos -> vein, split over eight agents; Agent-3's part has to wait for the operator. */
const DIAGRAM: Job[] = [
  box(1, 300, 700, "wayland", [90, 70], [350, 170]),
  box(1, 1_900, 800, "bwl", [90, 270], [350, 410]),
  arrow(1, 3_300, [220, 180], [220, 260]),
  wave(4, 5_400, 900, 130, 310, 150, 5, 4),
  box(2, 5_600, 900, "argos", [510, 270], [770, 410]),
  box(8, 5_800, 800, "agents", [510, 70], [770, 170]),
  box(7, 6_000, 800, "foot", [690, 520], [900, 620]),
  box(5, 6_200, 900, "vein", [930, 270], [1190, 410]),
  box(6, 6_400, 800, "chrome", [380, 520], [590, 620]),
  wave(1, 6_600, 900, 130, 310, 386, 5, 4),
  arrow(4, 7_500, [360, 340], [500, 340]),
  arrow(8, 7_900, [640, 180], [640, 260]),
  arrow(7, 8_100, [780, 510], [690, 420]),
  arrow(6, 8_300, [500, 510], [590, 420]),
  wave(2, 8_000, 900, 550, 730, 386, 5, 4),
  arrow(3, 0, [780, 340], [920, 340]),
  wave(3, 0, 700, 970, 1150, 386, 5, 4),
];

const FINALE_MS = 18_000;

const mix = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const ease = (t: number) => {
  const u = Math.min(Math.max(t, 0), 1);
  return u * u * (3 - 2 * u);
};
const along = (path: Point[], t: number): Point => {
  const at = t * (path.length - 1);
  const i = Math.min(Math.floor(at), path.length - 2);
  return mix(path[i], path[i + 1], at - i);
};

/** Time since the first recorded frame. */
class Clock {
  readonly #start = performance.now();
  now(): number {
    return performance.now() - this.#start;
  }
  async at(ms: number): Promise<void> {
    const left = ms - this.now();
    if (left > 0) await Bun.sleep(left);
  }
}

/** Turns board positions into the pixels of one window, which argos input uses. */
interface WindowMap {
  scale: Point;
  offset: Point;
}

class Agent {
  win!: WindowInfo;
  map!: WindowMap;
  at: Point = [BOARD.w / 2, BOARD.h / 2];

  constructor(readonly number: number, readonly session: Session) {}

  get name(): string {
    return `Agent-${this.number}`;
  }
  get color(): string {
    return COLORS[(this.number - 1) % COLORS.length];
  }

  pixel([x, y]: Point): Point {
    return [x * this.map.scale[0] + this.map.offset[0], y * this.map.scale[1] + this.map.offset[1]];
  }

  /** Learns the window's map from where the page sees two known pointer positions. */
  async calibrate(observer: Observer): Promise<void> {
    const seen = async (x: number, y: number, last?: Point): Promise<Point> => {
      await this.session.rpc.call("pointer", { win_id: this.win.win_id, kind: "move", x, y });
      return observer.until(`pointer of ${this.name}`, ({ peers }) => {
        const cursor = peers.get(this.name)?.cursor;
        return cursor && (!last || (cursor[0] !== last[0] && cursor[1] !== last[1])) && ([...cursor] as Point);
      });
    };
    const p: Point = [Math.round(this.win.width * 0.3), Math.round(this.win.height * 0.4)];
    const q: Point = [Math.round(this.win.width * 0.7), Math.round(this.win.height * 0.8)];
    const a = await seen(...p);
    const b = await seen(...q, a);
    const scale: Point = [(q[0] - p[0]) / (b[0] - a[0]), (q[1] - p[1]) / (b[1] - a[1])];
    this.map = { scale, offset: [p[0] - a[0] * scale[0], p[1] - a[1] * scale[1]] };
    this.at = b;
  }

  async pointer(kind: "move" | "down" | "up", to: Point): Promise<void> {
    const [x, y] = this.pixel(to);
    this.at = to;
    await this.session.rpc.call("pointer", { win_id: this.win.win_id, kind, x, y });
  }

  async key(key: string): Promise<void> {
    await this.session.rpc.call("key", { win_id: this.win.win_id, key });
  }

  /** Moves the cursor along `path`, a function of progress from 0 to 1, for `ms`. */
  async follow(clock: Clock, ms: number, path: (t: number) => Point, fps = 60): Promise<void> {
    const start = clock.now();
    for (let next = start; ; ) {
      const t = Math.min((clock.now() - start) / ms, 1);
      await this.pointer("move", path(t));
      if (t === 1) return;
      next = Math.max(next + 1000 / fps, clock.now());
      await clock.at(next);
    }
  }

  /** Drifts over the board until `until`, then stands at `end` when one is given. */
  async drift(clock: Clock, until: number, end?: Point): Promise<void> {
    const from = this.at;
    const start = clock.now();
    const ms = Math.max(until - start, 250);
    const phase = this.number * 2.4;
    const home: Point = [BOARD.w * (0.5 + 0.42 * Math.cos(phase)), BOARD.h * (0.5 + 0.4 * Math.sin(phase))];
    await this.follow(clock, ms, (t) => {
      const seconds = (start + t * ms) / 1000;
      const wander: Point = [home[0] + 80 * Math.sin(seconds * 1.1 + phase), home[1] + 50 * Math.cos(seconds * 1.5 + phase)];
      const joined = mix(from, wander, ease((t * ms) / 900));
      return end ? mix(joined, end, ease(1 - ((1 - t) * ms) / 700)) : joined;
    }, 30);
  }

  async draw(clock: Clock, job: Job): Promise<void> {
    await this.key(job.kind[0]); // p, b or a picks the tool
    await this.pointer("move", job.path[0]);
    await this.pointer("down", job.path[0]);
    await this.follow(clock, job.ms, (t) => along(job.path, ease(t)));
    await this.pointer("up", job.path.at(-1)!);
    if (job.label === undefined) return;
    for (const letter of job.label) {
      await this.key(letter);
      await Bun.sleep(45);
    }
    await this.key("Return");
  }

  /** Drifts over the board until `stop()` returns true. */
  async driftUntil(clock: Clock, stop: () => boolean): Promise<void> {
    const from = this.at;
    const start = clock.now();
    const phase = this.number * 2.4;
    const home: Point = [BOARD.w * (0.5 + 0.42 * Math.cos(phase)), BOARD.h * (0.5 + 0.4 * Math.sin(phase))];
    for (let next = start; !stop(); ) {
      const elapsed = clock.now() - start;
      const seconds = (start + elapsed) / 1000;
      const wander: Point = [home[0] + 80 * Math.sin(seconds * 1.1 + phase), home[1] + 50 * Math.cos(seconds * 1.5 + phase)];
      await this.pointer("move", mix(from, wander, ease(elapsed / 900)));
      next = Math.max(next + 1000 / 24, clock.now());
      await clock.at(next);
    }
  }

  async perform(clock: Clock, jobs: Job[], isRecordingDone: () => boolean): Promise<void> {
    for (const job of jobs) {
      await this.drift(clock, job.at, job.path[0]);
      await this.draw(clock, job);
    }
    await this.driftUntil(clock, isRecordingDone);
  }
}

/** Gives every agent its jobs. With fewer than eight agents, those present share the diagram. */
function assignJobs(agents: Agent[]): Map<Agent, Job[]> {
  const free = agents.filter((agent) => agent.name !== GATED);
  const width = (BOARD.w - 180) / agents.length;
  const finale = agents.map((agent, i) =>
    wave(agent.number, FINALE_MS + i * 120, 1_400, 90 + i * width, 90 + (i + 1) * width, 674, 14, 2));
  const jobs = new Map<Agent, Job[]>(agents.map((agent) => [agent, []]));
  for (const job of [...DIAGRAM, ...finale].sort((a, b) => a.at - b.at)) {
    const agent = agents[job.agent - 1] ?? free[(job.agent - 1) % free.length];
    jobs.get(agent)!.push(job);
  }
  return jobs;
}

/** Act 3: the agent hands its window over, and the operator passes the gate and gives it back. */
async function takeover(clock: Clock, observer: Observer, agent: Agent): Promise<void> {
  const { session, win } = agent;
  const win_id = win.win_id;
  const isLocked = async () => {
    const windows: WindowInfo[] = await session.rpc.call("windows");
    return windows.find((w) => w.win_id === win_id)!.human_control;
  };

  await clock.at(12_000);
  const viewer = await Rpc.open(session.socket("admin"));
  await viewer.call("viewer_attach");
  const handoff = session.run("handoff", String(win_id), "--reason", "approval code needed", "--timeout-ms", "60000");
  handoff.catch(() => {}); // reported where it is awaited
  await within(5_000, "the handoff's lock", (async () => { while (!(await isLocked())) await Bun.sleep(5); })());
  const refused = await session.cli("agent", "type", String(win_id), "agent input");
  check(refused.error?.code === HUMAN_CONTROL_LOCKED, `agent input during the handoff gave ${JSON.stringify(refused)}`);
  log(`${agent.name} is under human control; agent input was refused with ${refused.error.code}`);

  const pointer = (kind: "move" | "button", at: Point, pressed = false) => {
    const [local_x, local_y] = agent.pixel(at);
    agent.at = at;
    return viewer.call("viewer_pointer", { win_id, kind, local_x, local_y, pressed });
  };
  const click = async (at: Point) => {
    const from = agent.at;
    const start = clock.now();
    for (let t = 0; t < 1; await Bun.sleep(16)) {
      t = Math.min((clock.now() - start) / 600, 1);
      await pointer("move", mix(from, at, ease(t)));
    }
    await pointer("button", at, true);
    await pointer("button", at, false);
  };
  const SHIFT = { key: 42, mask: 1 };
  const shift = async (pressed: boolean) => {
    await viewer.call("viewer_key", { win_id, key: SHIFT.key, pressed });
    await viewer.call("viewer_modifiers", { win_id, depressed: pressed ? SHIFT.mask : 0, latched: 0, locked: 0, group: 0 });
  };
  const press = async (key: number) => {
    await viewer.call("viewer_key", { win_id, key, pressed: true });
    await viewer.call("viewer_key", { win_id, key, pressed: false });
  };

  await clock.at(12_500);
  await click([GATE.code.x, GATE.code.y]);
  await shift(true);
  await clock.at(13_300);
  await press(24); // O
  await clock.at(13_550);
  await press(37); // K
  await shift(false);
  await clock.at(13_900);
  await click([GATE.confirm.x, GATE.confirm.y]);
  await observer.until("the gate", ({ peers }) => peers.get(agent.name)?.gate === "verified");
  await session.waitWindow(`| ${agent.name} | LIVE`);

  await viewer.call("resume", { win_id });
  await within(5_000, "the handoff's return", handoff);
  check(!(await isLocked()), `${agent.name} is still locked after resume`);
  await viewer.call("viewer_detach");
  viewer.close();
  log(`the operator approved and gave ${agent.name} back at ${Math.round(clock.now())} ms`);
}

// --- storyboard ----------------------------------------------------------------------------------

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Every window's place on the recorded canvas: sessions stacked as rows, ROW_GAP apart. */
async function canvasRows(sessions: Session[]): Promise<Map<number, Rect>[]> {
  const rows: Map<number, Rect>[] = [];
  let top = 0;
  for (const session of sessions) {
    const windows: WindowInfo[] = await session.run("windows");
    rows.push(new Map(windows.map((w) => [w.win_id, { x: w.canvas_x, y: top + w.canvas_y, w: w.width, h: w.height }])));
    top += Math.max(...windows.map((w) => w.canvas_y + w.height)) + ROW_GAP;
  }
  return rows;
}

function storyboard(sessions: Session[], rows: Map<number, Rect>[], agents: Agent[]) {
  const place = (agent: Agent) => rows[sessions.indexOf(agent.session)].get(agent.win.win_id)!;
  const fit = (rects: Rect[], margin: number) => {
    const x0 = Math.min(...rects.map((r) => r.x));
    const y0 = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.w));
    const y1 = Math.max(...rects.map((r) => r.y + r.h));
    const zoom = Math.min((FRAME.w - 2 * margin) / (x1 - x0), (FRAME.h - 2 * margin) / (y1 - y0));
    return { center_x: (x0 + x1) / 2, center_y: (y0 + y1) / 2, zoom };
  };
  const first = fit([place(agents[0])], 50);
  const pair = fit(rows.slice(0, 2).flatMap((row) => [...row.values()]), 50);
  const gated = agents.find((agent) => agent.name === GATED)!;
  // At zoom 1 every pixel of the window is a pixel of the film.
  const closeUp = { ...fit([place(gated)], 0), zoom: 1 };
  const all = fit(rows.flatMap((row) => [...row.values()]), 50);
  return {
    keyframes: [
      { at_ms: 0, ...first, zoom: first.zoom * 1.4 },
      { at_ms: 3_500, ...first },
      { at_ms: 4_500, ...first },
      { at_ms: 6_300, ...pair },
      { at_ms: 9_500, ...pair },
      { at_ms: 11_000, ...closeUp },
      { at_ms: 15_500, ...closeUp },
      { at_ms: 18_000, ...all },
      { at_ms: DURATION_MS, ...all },
    ],
  };
}

// --- setup, recording, teardown --------------------------------------------------------------------

const BOARD_SCRIPT = join(import.meta.dir, "whiteboard_server.ts");

async function openWindows(session: Session, agents: Agent[], url: string, terminal: boolean): Promise<void> {
  // One after another, so that each window gets the same place in every run.
  for (const agent of agents) {
    const page = new URL("/", url);
    page.search = new URLSearchParams({ user: agent.name, color: agent.color, gate: agent.name === GATED ? "1" : "0" }).toString();
    await session.run("spawn", "google-chrome-stable", page.toString(), "--window-size=900,560",
      "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync");
    // The page names its state in the title once a frame shows it.
    agent.win = await session.waitWindow(`| ${agent.name} | ${agent.name === GATED ? "GATE" : "LIVE"}`);
  }
  if (terminal) {
    const title = "whiteboard statistics";
    await session.run("spawn", "foot", "--config=/dev/null", `--title=${title}`, "--font=monospace:size=20",
      "--override=locked-title=yes", "--override=pad=24x24", "--override=colors-dark.background=1e2326",
      "--override=colors-dark.foreground=d3c6aa", process.execPath, BOARD_SCRIPT, "watch", url);
    await session.waitWindow(title);
  }
}

async function capture(command: string[], stream: "stdout" | "stderr" = "stdout"): Promise<string> {
  const run = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  check((await run.exited) === 0, `${command[0]} failed with status ${run.exitCode}: ${stderr.trim()}`);
  return stream === "stdout" ? stdout : stderr;
}

/** Takes one still from each act and checks the film: its shape, and that it never stands still. */
async function inspectFilm(out: string): Promise<string[]> {
  const probe = JSON.parse(await capture(["ffprobe", "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,avg_frame_rate:format=duration", "-of", "json", out]));
  const { width, height, avg_frame_rate } = probe.streams[0];
  const seconds = Number(probe.format.duration);
  check(width === FRAME.w && height === FRAME.h && avg_frame_rate === `${FPS}/1`, `unexpected film: ${JSON.stringify(probe)}`);
  check(Math.abs(seconds - DURATION_MS / 1000) < 0.2, `the film lasts ${seconds} s`);
  const stills = await Promise.all(STILLS_MS.map(async (ms, i) => {
    const still = `${out.replace(/\.mp4$/, "")}-act${i + 1}.png`;
    await capture(["ffmpeg", "-v", "error", "-y", "-ss", String(ms / 1000), "-i", out, "-frames:v", "1", still]);
    return still;
  }));
  // Cursors move all the time, so a picture that stands still means that the recorder fell behind.
  const report = await capture(["ffmpeg", "-hide_banner", "-i", out, "-vf", "freezedetect=n=0.00001:d=1", "-f", "null", "-"], "stderr");
  const frozen = [...report.matchAll(/freeze_(start|duration): ([\d.]+)/g)].map(([, what, s]) => `${what} ${Number(s).toFixed(1)} s`);
  check(frozen.length === 0, `the film freezes: ${frozen.join(", ")}`);
  return stills;
}

/** Processes started inside the run directory's sessions, found by their environment or arguments. */
function strays(runDir: string): string[] {
  return readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const owned = command.includes(runDir) || readFileSync(`/proc/${pid}/environ`, "utf8").includes(runDir);
      return owned && command !== "" ? [`${pid} ${command.replaceAll("\0", " ").slice(0, 120)}`] : [];
    } catch {
      return []; // gone meanwhile, or another user's
    }
  });
}

async function main(options: Options): Promise<void> {
  const runDir = mkdtempSync(join(tmpdir(), "argos-demo-"));
  const sessions = Array.from({ length: options.sessions }, (_, i) => new Session(options.argos, `demo-${i + 1}`, runDir));
  const agents = Array.from({ length: options.sessions * options.chromesPerSession }, (_, i) =>
    new Agent(i + 1, sessions[Math.floor(i / options.chromesPerSession)]));
  const children: Bun.Subprocess[] = [];
  const broken = Promise.withResolvers<never>();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => broken.reject(new Error(`stopped by ${signal}`)));

  const perform = async () => {
    const server = Bun.spawn([process.execPath, BOARD_SCRIPT], { stdout: "pipe", stderr: "inherit", env: { ...process.env, PORT: "0" } });
    children.push(server);
    const banner = await within(10_000, "start the whiteboard", server.stdout.getReader().read());
    check(!banner.done, "the whiteboard did not start");
    const { url } = JSON.parse(new TextDecoder().decode(banner.value));
    const observer = new Observer(url, broken.reject);

    log(`whiteboard at ${url}; starting ${sessions.length} sessions with ${agents.length} Chromes`);
    await Promise.all(sessions.map((session) => session.start()));
    // The terminals stand in the middle rows, right of the Chromes.
    const middle = Math.floor(sessions.length / 2);
    const withTerminal = new Set(options.terminals ? [sessions[Math.max(middle - 1, 0)], sessions[middle]] : []);
    await Promise.all(sessions.map((session) =>
      openWindows(session, agents.filter((agent) => agent.session === session), url, withTerminal.has(session))));
    await observer.until("all peers", ({ peers }) => agents.every(({ name }) => peers.has(name)));
    await Promise.all(agents.map((agent) => agent.calibrate(observer)));
    // The operator's cursor waits in the corner until the takeover.
    await agents.find((agent) => agent.name === GATED)!.pointer("move", [BOARD.w - 14, BOARD.h - 8]);
    await Promise.all(agents.map((agent) => agent.session.run("wait-idle", String(agent.win.win_id), "--timeout-ms", "15000")));

    const storyboardPath = join(runDir, "storyboard.json");
    writeFileSync(storyboardPath, JSON.stringify(storyboard(sessions, await canvasRows(sessions), agents), null, 2));
    rmSync(options.out, { force: true });
    const recorder = Bun.spawn([options.argos, "record-canvas", "--runtime-dir", runDir,
      "--sessions", sessions.map((session) => session.name).join(","), "--storyboard", storyboardPath,
      "--out", options.out, "--fps", String(FPS), "--width", String(FRAME.w), "--height", String(FRAME.h),
      "--duration-ms", String(DURATION_MS)], { stdout: "inherit", stderr: "inherit" });
    children.push(recorder);
    let recordingDone = false;
    void recorder.exited.then((status) => {
      recordingDone = true;
      if (status !== 0) broken.reject(new Error(`argos record-canvas failed with status ${status}`));
    });
    // The encoder creates the film's file with the first frames.
    await within(15_000, "the recorder", (async () => { while (!existsSync(options.out)) await Bun.sleep(5); })());

    const clock = new Clock();
    log("recording");
    const jobs = assignJobs(agents);
    const performers = Promise.all(agents.map(async (agent) => {
      if (agent.name === GATED) await takeover(clock, observer, agent);
      await agent.perform(clock, jobs.get(agent)!, () => recordingDone);
    }));
    const drawn = DIAGRAM.length + agents.length;
    await within(120_000, "the end of the recording", recorder.exited);
    await performers;
    await observer.until(`${drawn} finished strokes`, ({ strokes }) =>
      strokes.size === drawn && [...strokes.values()].every((stroke) => stroke.done));
    check(observer.board.peers.size === agents.length, "a peer left the board");
    log(`recorded in ${(clock.now() / 1000).toFixed(1)} s; ${drawn} strokes by ${agents.length} peers`);

    const stills = await inspectFilm(options.out);
    console.log(JSON.stringify({ out: options.out, stills, strokes: drawn, peers: agents.length }));
  };

  try {
    await Promise.race([perform(), broken.promise]);
  } finally {
    await Promise.all(sessions.map((session) => session.stop()));
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
    // Chrome's crash handlers leave their process group and end shortly after it.
    let left = strays(runDir);
    for (const end = Date.now() + 5_000; left.length > 0 && Date.now() < end; left = strays(runDir)) await Bun.sleep(100);
    rmSync(runDir, { recursive: true, force: true });
    if (left.length > 0) {
      log(`processes left behind:\n${left.join("\n")}`);
      process.exitCode = 1;
    } else {
      log("stopped; no process left behind");
    }
  }
}

let options: Options;
try {
  options = parseOptions(process.argv.slice(2));
} catch (error) {
  console.error(`demo: ${(error as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
try {
  await main(options);
  process.exit();
} catch (error) {
  log((error as Error).message);
  process.exit(1);
}

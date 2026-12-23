/**
 * Records `argos attach --all` live inside the real niri desktop: a control terminal on the left keeps niri's
 * focus while the canvas on the right grows from one Chrome to eight, all drawing one diagram. An operator takes
 * one of them over, and one session is killed without the others noticing.
 *
 * It works on niri's empty trailing workspace only, stops at once when the picture would show anything else,
 * and always goes back to the workspace it started from. Whatever the control terminal shows is what the
 * commands really replied. The daemons and the first Chrome start before the film, so that it opens on a live
 * canvas; the terminal shows their commands while the film runs.
 *
 * The drawing driver follows run_demo.ts, which runs its own film when imported and therefore shares nothing.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BOARD, BoardMirror, GATE, followBoard, type Point, type StrokeKind } from "./whiteboard_server.ts";

const USAGE = `usage: bun record_in_niri.ts [options]

  --argos-bin PATH         argos binary (default: argos on PATH)
  --out PATH               MP4 to write (default: ./argos-in-niri-raw.mp4); five stills go beside it
  --sessions N             argos sessions, at least 2 (default: 4)
  --chromes-per-session M  Chromes in each session (default: 2)
  --dry-run                check the options, tools and choreography, and leave niri alone
  --help                   print this text

Run it from a shell inside niri, and leave mouse and keyboard alone until it ends: it stops, and deletes
the film, when another workspace or a foreign window comes into the picture. Silence notifications first.
Needs niri, wf-recorder, google-chrome-stable, foot, dbus-run-session, ffmpeg and ffprobe on PATH.
`;

const TOOLS = ["niri", "wf-recorder", "google-chrome-stable", "foot", "tail", "dbus-run-session", "ffmpeg", "ffprobe"];
const GATED = "Agent-3";
const COLORS = ["#a7c080", "#7fbbb3", "#dbbc7f", "#d699b6", "#e67e80", "#83c092", "#d3c6aa", "#a39ddb"];
const HUMAN_CONTROL_LOCKED = -32002;
const CONTROL_TITLE = "argos control";
const VIEWER_APP_ID = "argos-attach";

/** Moments of the acts, in milliseconds on the choreography's clock. */
const ACT = { scale: 11_000, takeover: 24_000, crash: 35_000, bomb: 36_000, maximize: 44_500, restore: 50_500, end: 51_000 };
/** When the clock waits for windows that are not up yet. */
const HOLD_MS = ACT.takeover - 200;
/** When each still is taken: one Chrome, the whole crew, the locked window, a dead session, the full canvas. */
const STILLS_MS = [9_500, HOLD_MS + 100, ACT.takeover + 3_600, ACT.bomb + 3_000, ACT.maximize + 3_000];

interface Options {
  /** The binary, or null when there is none at the given place. */
  argos: string | null;
  out: string;
  sessions: number;
  chromesPerSession: number;
  dryRun: boolean;
}

function parseOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      "argos-bin": { type: "string", default: "argos" },
      out: { type: "string", default: "./argos-in-niri-raw.mp4" },
      sessions: { type: "string", default: "4" },
      "chromes-per-session": { type: "string", default: "2" },
      "dry-run": { type: "boolean", default: false },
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
  if (sessions < 2) throw new Error("the demo kills one session, so it needs at least 2");
  if (sessions * chromesPerSession < 3) throw new Error(`the demo hands over ${GATED}, so it needs at least 3 Chromes`);
  const out = resolve(values.out!);
  if (!out.endsWith(".mp4")) throw new Error("--out must end in .mp4");
  const binary = Bun.which(values["argos-bin"]!) ?? resolve(values["argos-bin"]!);
  const argos = existsSync(binary) ? binary : null;
  if (!argos && !values["dry-run"]) throw new Error(`no argos binary at '${values["argos-bin"]}'`);
  return { argos, out, sessions, chromesPerSession, dryRun: values["dry-run"]! };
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

/** Asks again every few milliseconds until `look` finds something. */
async function poll<T>(ms: number, what: string, look: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(20)) {
    const found = await look();
    if (found) return found;
    check(Date.now() < end, `${what}: nothing after ${ms} ms`);
  }
}

/** Set when the teardown begins. From then on nothing new is started. */
let stopping = false;

const checkRunning = () => check(!stopping, "the demo is stopping");

async function capture(command: string[]): Promise<string> {
  const run = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  check((await run.exited) === 0, `${command.join(" ")} failed with status ${run.exitCode}: ${stderr.trim()}`);
  return stdout;
}

const hasEnded = (child: Bun.Subprocess) => child.exitCode !== null || child.signalCode !== null;

/** Ends a child politely, and by force when that takes too long. */
async function end(child: Bun.Subprocess | undefined): Promise<void> {
  if (!child || hasEnded(child)) return;
  child.kill("SIGTERM");
  await within(3_000, "end", child.exited).catch(() => child.kill("SIGKILL"));
  await child.exited;
}

// --- niri ----------------------------------------------------------------------------------------

interface Workspace {
  id: number;
  idx: number;
  output: string | null;
  is_active: boolean;
  is_focused: boolean;
  active_window_id: number | null;
}

interface NiriWindow {
  id: number;
  title: string | null;
  app_id: string | null;
  workspace_id: number | null;
}

const niriJson = async (...query: string[]): Promise<any> =>
  JSON.parse(await within(5_000, `niri msg ${query.join(" ")}`, capture(["niri", "msg", "-j", ...query])));
const niriAction = (...action: string[]): Promise<string> =>
  within(5_000, `niri ${action.join(" ")}`, capture(["niri", "msg", "action", ...action]));
const workspaces = (): Promise<Workspace[]> => niriJson("workspaces");
const niriWindows = (): Promise<NiriWindow[]> => niriJson("windows");

/** The empty workspace at the end of `output`, which niri always keeps. */
function trailingWorkspace(all: Workspace[], output: string): Workspace {
  const last = all.filter((w) => w.output === output).sort((a, b) => b.idx - a.idx)[0];
  check(last && last.active_window_id === null, `the last workspace of ${output} is not empty`);
  return last;
}

/**
 * The next action on the way to workspace `id`, or null when it has the focus or no longer exists.
 *
 * Indices belong to the focused monitor and shift as workspaces come and go, so they are read anew each time.
 * A workspace that has the focus is left alone: with workspace-auto-back-and-forth, niri would leave it.
 */
function stepTowards(all: Workspace[], id: number): string[] | null {
  const goal = all.find((w) => w.id === id);
  if (!goal || goal.is_focused) return null;
  const focused = all.find((w) => w.is_focused);
  if (goal.output && focused?.output !== goal.output) return ["focus-monitor", goal.output];
  return ["focus-workspace", String(goal.idx)];
}

async function goToWorkspace(id: number): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const step = stepTowards(await workspaces(), id);
    if (!step) return;
    await niriAction(...step);
    await Bun.sleep(50);
  }
  check(!stepTowards(await workspaces(), id), `niri does not go to workspace ${id}`);
}

async function focusWindow(id: number): Promise<void> {
  checkRunning();
  await niriAction("focus-window", "--id", String(id));
  await poll(2_000, `focus on window ${id}`, async () => (await niriJson("focused-window"))?.id === id);
}

/** Waits for the window a program just opened, and makes sure that it stands on `workspace`. */
async function newWindow(known: Set<number>, workspace: number, what: string, matches: (w: NiriWindow) => boolean): Promise<NiriWindow> {
  const window = await poll(15_000, what, async () => {
    checkRunning();
    return (await niriWindows()).find((w) => !known.has(w.id) && matches(w));
  });
  check(window.workspace_id === workspace, `${what} opened on another workspace`);
  return window;
}

/**
 * Calls `intrusion` as soon as `output` shows anything but `workspace`, or a window other than `ours` gets there.
 * The stream begins with niri's present state, so what is wrong already is reported too.
 */
function guardPicture(output: string, workspace: number, ours: Set<number>, intrusion: (what: string) => void): Bun.Subprocess {
  const stream = Bun.spawn(["niri", "msg", "-j", "event-stream"], { stdout: "pipe", stderr: "ignore" });
  const outputs = new Map<number, string | null>();
  const window = (w: NiriWindow) => {
    if (w.workspace_id === workspace && !ours.has(w.id)) intrusion("a foreign window opened on the demo's workspace");
  };
  const apply = (event: any) => {
    if (event.WorkspacesChanged) {
      for (const w of event.WorkspacesChanged.workspaces as Workspace[]) {
        outputs.set(w.id, w.output);
        if (w.output === output && w.is_active && w.id !== workspace) intrusion("another workspace came into the picture");
      }
    }
    const activated = event.WorkspaceActivated?.id;
    if (activated !== undefined && activated !== workspace && outputs.get(activated) === output) {
      intrusion("another workspace came into the picture");
    }
    if (event.OverviewOpenedOrClosed?.is_open) intrusion("the overview opened");
    if (event.WindowOpenedOrChanged) window(event.WindowOpenedOrChanged.window);
    for (const w of event.WindowsChanged?.windows ?? []) window(w);
  };
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of stream.stdout) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) if (line.startsWith("{")) apply(JSON.parse(line));
    }
    intrusion("niri's event stream ended");
  })().catch((error) => intrusion(`cannot follow niri: ${error.message}`));
  return stream;
}

// --- the control terminal --------------------------------------------------------------------------

const paint = (hex: string, text: string, bold = false) => {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return `\x1b[${bold ? "1;" : ""}38;2;${r};${g};${b}m${text}\x1b[0m`;
};
const GREEN = "#a7c080", BLUE = "#7fbbb3", YELLOW = "#dbbc7f", ORANGE = "#e69875", RED = "#e67e80", GREY = "#859289";

/** What the left window shows: a file that `tail` follows. Lines should fit 50 columns. */
class Control {
  constructor(readonly path: string) {
    writeFileSync(path, "\x1b[?25l");
  }
  say(text = ""): void {
    appendFileSync(this.path, text + "\n");
  }
  command(text: string, note = ""): void {
    this.say(`${paint(GREEN, "$", true)} ${text}${note && paint(GREY, `  # ${note}`)}`);
  }
  act(text: string): void {
    this.say(`\n${paint(YELLOW, text, true)}`);
  }
}

// --- argos ---------------------------------------------------------------------------------------

interface WindowInfo {
  win_id: number;
  title: string;
  width: number;
  height: number;
  human_control: boolean;
}

interface Reply {
  result?: any;
  error?: { code: number; message: string };
}

/** One JSON-RPC connection to a session's socket. The command line would be too slow for pointer motion. */
class Rpc {
  #socket: Socket;
  #calls = new Map<number, PromiseWithResolvers<any>>();
  #lastId = 0;
  #closed = false;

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
      this.#closed = true;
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
    if (this.#closed) return Promise.reject(new Error("argos closed the connection"));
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
  daemon?: Bun.Subprocess;
  rpc!: Rpc;
  /** The daemon's resident memory right after its start, in megabytes. */
  startMemory = "";
  /** Whether the demo killed the daemon, which from then on fails every call. */
  killed = false;

  /** The session lives in `base`/argos, where the command line looks for it when `base` is $XDG_RUNTIME_DIR. */
  constructor(readonly argos: string, readonly name: string, readonly base: string) {}

  get runDir(): string {
    return join(this.base, "argos");
  }
  socket(kind: "agent" | "admin"): string {
    return join(this.runDir, this.name, `${kind}.sock`);
  }

  /** Starts the daemon, which prints one line once it accepts connections. */
  async start(): Promise<void> {
    checkRunning();
    const daemon = Bun.spawn([this.argos, "start", "--session", this.name, "--runtime-dir", this.runDir], {
      stdout: "pipe",
      stderr: "inherit",
    });
    this.daemon = daemon;
    const banner = await within(10_000, `start ${this.name}`, daemon.stdout.getReader().read());
    check(!banner.done, `the daemon of ${this.name} did not start`);
    this.rpc = await Rpc.open(this.socket("agent"));
    const [, kb] = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${daemon.pid}/status`, "utf8"))!;
    this.startMemory = (Number(kb) / 1024).toFixed(1);
  }

  /** Runs `argos --session NAME ARGS` and returns its JSON-RPC reply. */
  async cli(...args: string[]): Promise<Reply> {
    const run = Bun.spawn([this.argos, "--session", this.name, ...args], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, XDG_RUNTIME_DIR: this.base },
    });
    const text = await new Response(run.stdout).text();
    check(text !== "", `argos ${args[0]} on ${this.name} failed with status ${await run.exited}`);
    return JSON.parse(text);
  }

  async run(...args: string[]): Promise<any> {
    const { result, error } = await this.cli(...args);
    check(!error, `argos ${args.join(" ")} on ${this.name}: ${error?.code} ${error?.message}`);
    return result;
  }

  waitWindow(title: string): Promise<WindowInfo> {
    return this.run("wait-window", "--title", title, "--timeout-ms", "30000");
  }

  async stop(): Promise<void> {
    this.rpc?.close();
    if (!this.daemon) return;
    if (!hasEnded(this.daemon)) await within(5_000, "argos stop", this.cli("stop")).catch(() => {});
    await within(10_000, `stop ${this.name}`, this.daemon.exited).catch(() => this.daemon!.kill("SIGKILL"));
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
  /** Earliest start on the choreography's clock. */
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

/**
 * The diagram wayland -> bwl -> argos -> vein. Agent-1 begins it alone, and each later agent adds its part as
 * soon as it is up. Agent-3 is gated, so the arrow from argos to vein is missing until the operator lets it through.
 */
const DIAGRAM: Job[] = [
  box(1, 2_800, 900, "wayland", [90, 70], [350, 170]),
  arrow(1, 5_000, [220, 180], [220, 260]),
  box(1, 6_300, 1_100, "bwl", [90, 270], [350, 410]),
  wave(1, 9_000, 1_300, 130, 310, 150, 5, 4),
  wave(1, 13_000, 1_300, 130, 310, 386, 5, 4),
  box(2, 12_000, 1_000, "argos", [510, 270], [770, 410]),
  arrow(2, 14_500, [360, 340], [500, 340]),
  wave(2, 17_000, 1_300, 550, 730, 386, 5, 4),
  box(4, 14_500, 1_000, "vein", [930, 270], [1190, 410]),
  wave(4, 19_000, 1_300, 970, 1150, 386, 5, 4),
  box(5, 16_500, 900, "agents", [510, 70], [770, 170]),
  arrow(5, 19_000, [640, 180], [640, 260]),
  wave(5, 21_000, 1_300, 550, 730, 150, 5, 4),
  box(6, 17_500, 900, "chrome", [380, 520], [590, 620]),
  arrow(6, 20_000, [500, 510], [590, 420]),
  wave(6, 22_000, 1_300, 420, 550, 602, 4, 3),
  box(7, 19_500, 900, "foot", [690, 520], [900, 620]),
  arrow(7, 21_500, [780, 510], [690, 420]),
  wave(7, 23_000, 1_300, 730, 860, 602, 4, 3),
  box(8, 20_500, 900, "human", [930, 70], [1190, 170]),
  arrow(8, 22_500, [925, 178], [775, 262]),
  wave(8, 24_000, 1_300, 970, 1150, 150, 5, 4),
  arrow(3, ACT.takeover, [780, 340], [920, 340]),
];

/**
 * The survivors' waves. They are in the middle of the first when the bomb falls, braid it with the second, and
 * draw the third in full view.
 */
const FINALE = [
  { at: ACT.bomb - 300, ms: 2_600, y: 674, height: 14 },
  { at: ACT.bomb + 3_200, ms: 2_600, y: 674, height: -14 },
  { at: ACT.maximize + 800, ms: 2_600, y: 32, height: 14 },
];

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

/** Time since the choreography began. It stands still while the film waits for something slow. */
class Clock {
  #start = performance.now();
  /** The time at which the clock was stopped, while it is. */
  #stopped?: number;
  #holds: { at: number; ms: number }[] = [];

  now(): number {
    return this.#stopped ?? performance.now() - this.#start;
  }
  async at(ms: number): Promise<void> {
    for (let left; (left = ms - this.now()) > 0; ) await Bun.sleep(left);
  }
  /** Stops the clock until `work` ends. */
  async hold(work: Promise<unknown>): Promise<void> {
    const at = this.now();
    const began = performance.now();
    this.#stopped = at;
    try {
      await work;
    } finally {
      this.#start = performance.now() - at;
      this.#stopped = undefined;
      this.#holds.push({ at, ms: performance.now() - began });
    }
  }
  /** The real time from the beginning to the clock's `ms`. */
  real(ms: number): number {
    return this.#holds.reduce((sum, hold) => (hold.at < ms ? sum + hold.ms : sum), ms);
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

  /** Does the jobs, then drifts until the end. An agent whose session the demo killed just stops. */
  async perform(clock: Clock, jobs: Job[]): Promise<void> {
    try {
      for (const job of jobs) {
        if (clock.now() > ACT.end - job.ms) break;
        await this.drift(clock, job.at, job.path[0]);
        await this.draw(clock, job);
      }
      if (clock.now() < ACT.end) await this.drift(clock, ACT.end);
    } catch (error) {
      if (!this.session.killed) throw error;
    }
  }
}

/** Gives every agent its jobs. With fewer than eight agents, those present share the diagram. */
function assignJobs(agents: Agent[], doomed: Session): Map<Agent, Job[]> {
  const free = agents.filter((agent) => agent.name !== GATED);
  const survivors = agents.filter((agent) => agent.session !== doomed);
  const width = (BOARD.w - 180) / survivors.length;
  const finale = FINALE.flatMap(({ at, ms, y, height }) => survivors.map((agent, i) =>
    wave(agent.number, at + i * 100, ms, 90 + i * width, 90 + (i + 1) * width, y, height, 2)));
  const jobs = new Map<Agent, Job[]>(agents.map((agent) => [agent, []]));
  for (const job of [...DIAGRAM, ...finale].sort((a, b) => a.at - b.at)) {
    const agent = agents[job.agent - 1] ?? free[(job.agent - 1) % free.length];
    jobs.get(agent)!.push(job);
  }
  return jobs;
}

/** Windows that open one after another in one session, from `at` on. */
interface Stage {
  at: number;
  session: Session;
  agents: Agent[];
  terminal: boolean;
}

/** Everything but the first agent, which is there from the start. The terminals stand in the middle rows. */
function planStages(sessions: Session[], agents: Agent[]): Stage[] {
  const middle = Math.floor(sessions.length / 2);
  return sessions.map((session, i) => ({
    at: i === 0 ? ACT.scale + 900 : ACT.scale + 2_600 + (5_200 * (i - 1)) / Math.max(sessions.length - 2, 1),
    session,
    agents: agents.slice(1).filter((agent) => agent.session === session),
    terminal: i === middle - 1 || i === middle,
  }));
}

/** Asks niri which window has the focus, and shows the answer. */
async function showFocus(control: Control): Promise<void> {
  control.command("niri msg focused-window");
  const focused: NiriWindow | null = await niriJson("focused-window");
  const here = focused?.title === CONTROL_TITLE;
  control.say(`  -> ${here ? `${paint(BLUE, `"${CONTROL_TITLE}"`)}  ${paint(GREY, "(focus stays HERE)")}` : paint(RED, "another window")}`);
}

/** Act 1, on the left: what runs, who draws, and that niri's focus stays here. */
async function introduce(clock: Clock, control: Control, agent: Agent, url: string): Promise<void> {
  const { session } = agent;
  control.say(paint(YELLOW, "argos: isolated desktops for AI agents", true));
  await clock.at(500);
  control.act(`# 1. Start a headless Wayland desktop (${session.startMemory} MB RSS)`);
  await clock.at(1_200);
  control.command(`argos start --session ${session.name}`);
  control.say(`  ${paint(GREEN, "running")}, pid ${session.daemon!.pid}`);
  await clock.at(2_600);
  control.command(`argos --session ${session.name} spawn \\`);
  control.say("    google-chrome-stable \\");
  control.say(`    ${new URL("/", url)}?user=${agent.name}`);
  await clock.at(4_300);
  control.say(`  ${paint(BLUE, `window ${agent.win.win_id}`)}: a full Chrome, running headless`);
  await clock.at(5_800);
  control.say(`  ${paint(agent.color, agent.name)} draws with argos pointer + key input`);
  await clock.at(7_600);
  control.say();
  await showFocus(control);
}

/** Act 2: the other windows open on camera, and each agent goes to `join` as soon as it can draw. */
async function scaleOut(
  clock: Clock, control: Control, observer: Observer, stages: Stage[], url: string, join: (agent: Agent) => void,
): Promise<void> {
  await clock.at(ACT.scale);
  const agents = stages.flatMap((stage) => stage.agents);
  control.act(`# 2. Scale live: ${stages.length} compositors, ${agents.length + 1} isolated Chromes`);
  await Promise.all(stages.map(async ({ at, session, agents, terminal }) => {
    await clock.at(at);
    // One after another, so that each window gets the same place in every run.
    for (const agent of agents) {
      control.command(`argos --session ${session.name} spawn google-chrome-stable`);
      const began = performance.now();
      await openChrome(agent, url);
      await agent.calibrate(observer);
      const seconds = ((performance.now() - began) / 1000).toFixed(1);
      control.say(`  ${paint(agent.color, agent.name)} joined from ${session.name} after ${seconds} s`);
      join(agent);
    }
    if (terminal) {
      control.command(`argos --session ${session.name} spawn foot`);
      await openTerminal(session, url);
    }
  }));
  const windows = await Promise.all(stages.map(({ session }) => session.run("windows")));
  control.say(`  ${paint(GREEN, String(windows.flat().length), true)} windows in ${stages.length} sessions, on one canvas`);
  await showFocus(control);
}

/** Act 3: the agent hands its window over, and the operator passes the gate and gives it back. */
async function takeover(clock: Clock, control: Control, observer: Observer, agent: Agent): Promise<void> {
  const { session, win } = agent;
  const win_id = win.win_id;
  const id = String(win_id);
  const isLocked = async () => {
    const windows: WindowInfo[] = await session.rpc.call("windows");
    return windows.find((w) => w.win_id === win_id)!.human_control;
  };

  await clock.at(ACT.takeover);
  const viewer = await Rpc.open(session.socket("admin"));
  await viewer.call("viewer_attach");
  await clock.at(ACT.takeover + 300);
  control.act(`# 3. ${agent.name} hits a gate -> hand off to human`);
  await clock.at(ACT.takeover + 1_000);
  const reason = "approval needed";
  control.command(`argos --session ${session.name} handoff ${id} \\`);
  control.say(`    --reason "${reason}"`);
  const handoff = session.run("handoff", id, "--reason", reason, "--timeout-ms", "60000");
  handoff.catch(() => {}); // reported where it is awaited
  await poll(5_000, "the handoff's lock", isLocked);
  control.say(`  ${paint(ORANGE, "window locked, waiting for the operator")}`);

  await clock.at(ACT.takeover + 2_600);
  control.command(`argos --session ${session.name} type ${id} "bypass"`);
  const { error } = await session.cli("type", id, "bypass");
  check(error?.code === HUMAN_CONTROL_LOCKED, `agent input during the handoff gave ${JSON.stringify(error ?? "a result")}`);
  control.say(`  ${paint(RED, `ERROR ${error.code}: HumanControlLocked`, true)}`);
  const refused = clock.now();

  const pointer = (kind: "move" | "button", at: Point, pressed = false) => {
    const [local_x, local_y] = agent.pixel(at);
    agent.at = at;
    return viewer.call("viewer_pointer", { win_id, kind, local_x, local_y, pressed });
  };
  const click = async (at: Point) => {
    const from = agent.at;
    const start = clock.now();
    for (let t = 0; t < 1; await Bun.sleep(16)) {
      t = Math.min((clock.now() - start) / 800, 1);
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

  // Long enough to read the refusal.
  await clock.at(Math.max(ACT.takeover + 4_400, refused + 1_500));
  await click([GATE.code.x, GATE.code.y]);
  await shift(true);
  await clock.at(ACT.takeover + 5_600);
  await press(24); // O
  await clock.at(ACT.takeover + 5_900);
  await press(37); // K
  await shift(false);
  await clock.at(ACT.takeover + 6_400);
  await click([GATE.confirm.x, GATE.confirm.y]);
  await observer.until("the gate", ({ peers }) => peers.get(agent.name)?.gate === "verified");
  await session.waitWindow(`| ${agent.name} | LIVE`);
  control.say(`  ${paint(ORANGE, "operator approved")}`);

  control.command(`argos --session ${session.name} resume ${id}`);
  await session.run("resume", id);
  await within(5_000, "the handoff's return", handoff);
  check(!(await isLocked()), `${agent.name} is still locked after resume`);
  await viewer.call("viewer_detach");
  viewer.close();
  control.say(`  ${paint(GREEN, "resumed!", true)}`);
  log(`the operator gave ${agent.name} back at ${Math.round(clock.now())} ms`);
}

/** Act 4: one daemon dies the hard way. Its children go to `orphans`, because nobody else would end them. */
async function dropBomb(clock: Clock, control: Control, sessions: Session[], orphans: Set<string>): Promise<void> {
  await clock.at(ACT.crash);
  control.act("# 4. Kill one compositor mid-flight (SIGKILL)");
  const [doomed, ...survivors] = sessions;
  const { pid } = doomed.daemon!;
  await clock.at(ACT.bomb);
  control.command(`kill -9 ${pid}`, doomed.name);
  for (const process of descendants(pid)) orphans.add(identity(process));
  doomed.killed = true;
  process.kill(pid, "SIGKILL");
  await within(2_000, `the end of ${doomed.name}`, doomed.daemon!.exited);
  control.say(`  ${paint(RED, `${doomed.name}: dead`, true)}`);
  await clock.at(ACT.bomb + 1_200);
  const windows = await Promise.all(survivors.map((session) => session.run("windows")));
  const names = survivors.length === 1 ? survivors[0].name : `${survivors[0].name}..${sessions.length}`;
  control.say(`  ${paint(GREEN, `${names}: alive`, true)} (${windows.flat().length} windows)`);
}

/** Act 5: the canvas takes the whole screen for a while. */
async function maximize(clock: Clock, control: Control, viewer: number): Promise<void> {
  await clock.at(ACT.maximize - 1_300);
  control.act("# 5. The whole canvas, live inside niri");
  control.command("niri msg action maximize-column");
  await clock.at(ACT.maximize);
  await focusWindow(viewer);
  await niriAction("maximize-column");
  await clock.at(ACT.restore);
  checkRunning();
  await niriAction("maximize-column");
}

// --- processes -----------------------------------------------------------------------------------

interface Process {
  pid: number;
  parent: number;
  /** When it started, which tells it from a later process with the same number. */
  started: string;
  command: string;
}

const identity = ({ pid, started }: Process) => `${pid}@${started}`;

/** All processes but zombies. */
function processes(): Process[] {
  return readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
      return fields[0] === "Z" ? [] : [{ pid: Number(pid), parent: Number(fields[1]), started: fields[19], command }];
    } catch {
      return []; // gone meanwhile
    }
  });
}

function descendants(root: number): Process[] {
  const all = processes();
  const found: Process[] = [];
  for (let parents = new Set([root]); parents.size > 0; ) {
    const children = all.filter((process) => parents.has(process.parent));
    found.push(...children);
    parents = new Set(children.map((child) => child.pid));
  }
  return found;
}

/** What still runs of the demo: named in `orphans`, or with `base` in its arguments or environment. */
function leftovers(base: string, orphans: Set<string>): Process[] {
  return processes().filter((process) => {
    if (orphans.has(identity(process)) || process.command.includes(base)) return true;
    try {
      return readFileSync(`/proc/${process.pid}/environ`, "utf8").includes(base);
    } catch {
      return false; // another user's
    }
  });
}

/** Lets the leftovers end by themselves, then kills them. Fails when some survive even that. */
async function sweep(base: string, orphans: Set<string>): Promise<void> {
  const none = () => leftovers(base, orphans).length === 0;
  await poll(3_000, "sweep", none).catch(() => {});
  for (const { pid, command } of leftovers(base, orphans)) {
    log(`killing leftover ${pid} ${command.slice(0, 80)}`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {} // gone meanwhile
  }
  await poll(5_000, "processes left behind", none);
}

// --- setup, recording, teardown --------------------------------------------------------------------

const BOARD_SCRIPT = join(import.meta.dir, "whiteboard_server.ts");
const FOOT_STYLE = ["--config=/dev/null", "--override=locked-title=yes", "--override=colors-dark.background=1e2326",
  "--override=colors-dark.foreground=d3c6aa"];

/** Opens the agent's Chrome, with its tabs and address bar, and waits until the page is ready. */
async function openChrome(agent: Agent, url: string): Promise<void> {
  checkRunning();
  const gated = agent.name === GATED;
  const page = new URL("/", url);
  page.search = new URLSearchParams({ user: agent.name, color: agent.color, gate: gated ? "1" : "0" }).toString();
  await agent.session.run("spawn", "google-chrome-stable", page.toString(), "--window-size=900,560",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync");
  // The page names its state in the title once a frame shows it.
  agent.win = await agent.session.waitWindow(`| ${agent.name} | ${gated ? "GATE" : "LIVE"}`);
}

/** Opens a terminal with the whiteboard's live statistics. */
async function openTerminal(session: Session, url: string): Promise<void> {
  checkRunning();
  const title = "whiteboard statistics";
  await session.run("spawn", "foot", ...FOOT_STYLE, `--title=${title}`, "--font=monospace:size=20",
    "--override=pad=24x24", process.execPath, BOARD_SCRIPT, "watch", url);
  await session.waitWindow(title);
}

/** Ends the recording so that wf-recorder completes the file. */
async function finishRecording(recorder: Bun.Subprocess): Promise<void> {
  if (!hasEnded(recorder)) recorder.kill("SIGINT");
  await within(30_000, "wf-recorder's end", recorder.exited).catch(async (error) => {
    recorder.kill("SIGKILL");
    await recorder.exited;
    throw error;
  });
  check(recorder.exitCode === 0, `wf-recorder failed with status ${recorder.exitCode ?? recorder.signalCode}`);
}

/** Checks the film and takes the stills. `lead` is how long it had run when the choreography on `clock` began. */
async function inspectFilm(out: string, lead: number, clock: Clock) {
  const { streams: [video], format } = JSON.parse(await capture(["ffprobe", "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,pix_fmt,width,height,avg_frame_rate:format=duration", "-of", "json", out]));
  const seconds = Number(format.duration);
  check(video && Math.abs(seconds - (lead + clock.real(ACT.end)) / 1000) < 2, `unexpected film: ${JSON.stringify({ video, format })}`);
  const stills = await Promise.all(STILLS_MS.map(async (ms, i) => {
    const still = `${out.replace(/\.mp4$/, "")}-s${i + 1}.png`;
    await capture(["ffmpeg", "-v", "error", "-y", "-ss", String((lead + clock.real(ms)) / 1000), "-i", out, "-frames:v", "1", still]);
    check(existsSync(still), `no frame at ${ms} ms`);
    return still;
  }));
  const [frames, per] = video.avg_frame_rate.split("/").map(Number);
  return { seconds, fps: Math.round((frames / per) * 10) / 10, width: video.width, height: video.height, pix_fmt: video.pix_fmt, stills };
}

async function main(options: Options, argos: string): Promise<void> {
  check(process.env.WAYLAND_DISPLAY && process.env.NIRI_SOCKET, "WAYLAND_DISPLAY and NIRI_SOCKET must be set: run this inside niri");
  for (const tool of TOOLS) check(Bun.which(tool), `${tool} is not on PATH`);
  mkdirSync(dirname(options.out), { recursive: true });

  const base = mkdtempSync(join(tmpdir(), "argos-niri-"));
  const sessions = Array.from({ length: options.sessions }, (_, i) => new Session(argos, `demo-${i + 1}`, base));
  const agents = Array.from({ length: options.sessions * options.chromesPerSession }, (_, i) =>
    new Agent(i + 1, sessions[Math.floor(i / options.chromesPerSession)]));
  const orphans = new Set<string>();
  let server: Bun.Subprocess | undefined;
  let foot: Bun.Subprocess | undefined;
  let viewer: Bun.Subprocess | undefined;
  let guard: Bun.Subprocess | undefined;
  let recorder: Bun.Subprocess | undefined;
  /** The workspace to go back to, once niri has been told to leave it. */
  let original: Workspace | undefined;
  /** The way to the demo's workspace, which must have ended before the way back begins. */
  let leaving: Promise<void> | undefined;
  let intruded = false;

  const broken = Promise.withResolvers<never>();
  broken.promise.catch(() => {}); // it may break before anyone waits
  // They stay installed, so that a second Ctrl+C does not cut the teardown short.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => broken.reject(new Error(`stopped by ${signal}`)));

  const perform = async () => {
    mkdirSync(join(base, "argos"), { mode: 0o700 });
    const board = Bun.spawn([process.execPath, BOARD_SCRIPT], { stdout: "pipe", stderr: "inherit", env: { ...process.env, PORT: "0" } });
    server = board;
    const banner = await within(10_000, "start the whiteboard", board.stdout.getReader().read());
    check(!banner.done, "the whiteboard did not start");
    const { url } = JSON.parse(new TextDecoder().decode(banner.value));
    const observer = new Observer(url, broken.reject);

    log(`whiteboard at ${url}; starting ${sessions.length} sessions and the first of ${agents.length} Chromes`);
    // All sessions, because the viewer never looks for those that start after it.
    await Promise.all(sessions.map((session) => session.start()));
    const first = agents[0];
    await openChrome(first, url);
    await first.calibrate(observer);
    await first.session.run("wait-idle", String(first.win.win_id), "--timeout-ms", "15000");

    // Only now, with everything warm, does the demo touch the desktop.
    const control = new Control(join(base, "control.log"));
    checkRunning();
    const { name: output } = await niriJson("focused-output");
    const before = await workspaces();
    const target = trailingWorkspace(before, output);
    const known = new Set((await niriWindows()).map((w) => w.id));
    checkRunning();
    original = before.find((w) => w.is_focused);
    check(original, "niri names no focused workspace");
    leaving = goToWorkspace(target.id);
    await leaving;
    log(`on the empty workspace ${target.idx} of ${output}; workspace ${original.idx} comes back at the end`);

    checkRunning();
    foot = Bun.spawn(["foot", ...FOOT_STYLE, `--title=${CONTROL_TITLE}`, "--font=monospace:size=15", "--override=pad=20x20",
      "tail", "-n", "+1", "-f", control.path], { stdout: "ignore", stderr: "inherit" });
    const left = await newWindow(known, target.id, "the control terminal", (w) => w.title === CONTROL_TITLE);
    checkRunning();
    viewer = Bun.spawn([argos, "attach", "--all", "--runtime-dir", join(base, "argos"),
      "--sessions", sessions.map((session) => session.name).join(","), "--fps", "60", "--width", "1600", "--height", "1000"],
      { stdout: "ignore", stderr: "inherit" });
    const right = await newWindow(known, target.id, "the argos viewer", (w) => w.app_id === VIEWER_APP_ID);
    await focusWindow(left.id);
    await niriAction("set-column-width", "36%");
    await focusWindow(right.id);
    await niriAction("set-column-width", "64%");
    // niri scrolls only as far as the focused column needs at its present width. So once both have their final
    // widths, going left and right again brings the pair fully into view.
    for (const window of [left, right, left]) {
      await Bun.sleep(600);
      await focusWindow(window.id);
    }
    await Bun.sleep(600);
    check(!hasEnded(viewer), "the argos viewer ended early");

    guard = guardPicture(output, target.id, new Set([left.id, right.id]), (what) => {
      if (stopping || intruded) return;
      intruded = true;
      broken.reject(new Error(`${what}, so the recording stops`));
    });
    await Bun.sleep(200);
    checkRunning();
    check(!intruded, "the picture is not the demo's alone");

    rmSync(options.out, { force: true });
    // yuv420p, because most players refuse what x264 makes of a desktop's full chroma.
    const film = Bun.spawn(["wf-recorder", "-y", "-o", output, "-f", options.out, "-c", "libx264", "-x", "yuv420p",
      "-p", "preset=veryfast", "-p", "crf=18"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    recorder = film;
    void film.exited.then(() => {
      if (!stopping && clock.now() < ACT.end) broken.reject(new Error("wf-recorder ended early"));
    });
    let clock = new Clock();
    await poll(10_000, "wf-recorder", () => existsSync(options.out));
    const filming = performance.now();
    await Bun.sleep(400);
    checkRunning();

    clock = new Clock();
    const lead = performance.now() - filming;
    log("recording");
    const jobs = assignJobs(agents, sessions[0]);
    const performers: Promise<void>[] = [];
    const begin = (agent: Agent) => {
      const performer = agent.perform(clock, jobs.get(agent)!);
      performer.catch(broken.reject); // at once, though it is awaited only at the end
      performers.push(performer);
    };
    begin(first);
    let complete = false;
    const crew = scaleOut(clock, control, observer, planStages(sessions, agents), url, (agent) => {
      // The operator's cursor waits in the corner until the takeover.
      if (agent.name === GATED) void agent.pointer("move", [BOARD.w - 14, BOARD.h - 8]).catch(broken.reject);
      else begin(agent);
    }).then(() => { complete = true; });
    await Promise.all([
      introduce(clock, control, first, url),
      crew,
      clock.at(HOLD_MS).then(async () => {
        if (complete) return;
        log("the choreography waits for the last windows");
        await clock.hold(crew);
      }),
      crew.then(async () => {
        const gated = agents.find((agent) => agent.name === GATED)!;
        await takeover(clock, control, observer, gated);
        begin(gated);
      }),
      dropBomb(clock, control, sessions, orphans),
      maximize(clock, control, right.id),
    ]);
    await Promise.all(performers);
    await clock.at(ACT.end);
    await finishRecording(film);

    const planned = [...jobs.values()].flat().length;
    const drawn = [...observer.board.strokes.values()].filter((stroke) => stroke.done).length;
    log(`recorded; ${drawn} of ${planned} strokes finished`);
    return { lead, clock, drawn, planned };
  };

  const problems: string[] = [];
  /** One step of the teardown. Its failure is reported and never keeps the next steps from running. */
  const step = async (what: string, work: () => Promise<unknown> | undefined) => {
    try {
      await work();
    } catch (error) {
      problems.push(`${what}: ${(error as Error).message}`);
    }
  };
  let recorded: Awaited<ReturnType<typeof perform>> | undefined;
  try {
    recorded = await Promise.race([perform(), broken.promise]);
  } catch (error) {
    problems.push((error as Error).message);
  } finally {
    stopping = true;
    if (!recorded) await step("stop wf-recorder", () => recorder && finishRecording(recorder));
    await step("stop watching niri", () => end(guard));
    await step("close the windows", () => Promise.all([end(viewer), end(foot)]));
    // As early as it can be: the rest of the teardown needs no desktop.
    await leaving?.catch(() => {}); // perform() reports it
    await step("go back to the workspace", () => original && goToWorkspace(original.id));
    await step("stop the sessions", () => Promise.all(sessions.map((session) => session.stop())));
    await step("stop the whiteboard", () => end(server));
    await step("end what is left", () => sweep(base, orphans));
    await step("delete the run directory", async () => { Bun.spawnSync(["rm", "-rf", base]); });
    if (intruded) {
      await step("delete the film", async () => rmSync(options.out, { force: true }));
      log("deleted the film, which may show more than the demo");
    }
  }
  if (recorded) {
    const { lead, clock, drawn, planned } = recorded;
    await step("inspect the film", async () =>
      console.log(JSON.stringify({ out: options.out, ...(await inspectFilm(options.out, lead, clock)), strokes: drawn, planned })));
  }
  check(problems.length === 0, problems.join("\ndemo: "));
  log("stopped; no process left behind");
}

// --- dry run -------------------------------------------------------------------------------------

/** Checks what can be checked without niri, Chrome or argos, and says what a real run would lack. */
function rehearse(options: Options): void {
  const place = (id: number, idx: number, output: string, window: number | null, active = false, focused = false): Workspace =>
    ({ id, idx, output, active_window_id: window, is_active: active, is_focused: focused });
  const desk = [place(11, 3, "A", null), place(12, 1, "A", 7, true, true), place(13, 2, "A", 8), place(14, 4, "B", null, true)];
  check(trailingWorkspace(desk, "A").id === 11, "the trailing workspace of A should be 11");
  let refused = false;
  try {
    trailingWorkspace(desk.filter((w) => w.id !== 11), "A");
  } catch {
    refused = true;
  }
  check(refused, "a workspace with windows must never be taken");
  const steps = [12, 13, 14, 99].map((id) => stepTowards(desk, id)?.join(" ") ?? null);
  check(Bun.deepEquals(steps, [null, "focus-workspace 2", "focus-monitor B", null]), `wrong ways: ${JSON.stringify(steps)}`);

  const sessions = Array.from({ length: options.sessions }, (_, i) => new Session("argos", `demo-${i + 1}`, "/nowhere"));
  const agents = Array.from({ length: options.sessions * options.chromesPerSession }, (_, i) =>
    new Agent(i + 1, sessions[Math.floor(i / options.chromesPerSession)]));
  const jobs = assignJobs(agents, sessions[0]);
  // When each agent can start to draw, if every window takes WINDOW_MS to open.
  const WINDOW_MS = 1_300;
  const joins = new Map<Agent, number>([[agents[0], 0]]);
  let crewed = 0;
  for (const stage of planStages(sessions, agents)) {
    stage.agents.forEach((agent, i) => joins.set(agent, stage.at + (i + 1) * WINDOW_MS));
    crewed = Math.max(crewed, stage.at + (stage.agents.length + Number(stage.terminal)) * WINDOW_MS);
  }
  joins.set(agents.find((agent) => agent.name === GATED)!, ACT.takeover + 8_500);
  if (crewed > HOLD_MS) log(`with ${agents.length} Chromes, the film waits for windows before act 3`);
  for (const [agent, own] of jobs) {
    let free = joins.get(agent)!;
    for (const job of own) {
      check(job.path.every(([x, y]) => x >= 0 && x <= BOARD.w && y >= 0 && y <= BOARD.h), `${agent.name} draws off the board`);
      const start = Math.max(job.at, free + 250);
      const inFinale = FINALE.some(({ at }) => job.at >= at);
      check(!inFinale || start - job.at < 300 || agents.length < 8, `${agent.name} comes late to the finale`);
      free = start + job.ms + 60 * (job.label?.length ?? 0) + 100;
    }
    const last = agent.session === sessions[0] ? ACT.bomb : ACT.end;
    check(free <= last || agents.length < 8, `${agent.name} is not done in time`);
  }
  check(processes().some(({ pid }) => pid === process.pid), "cannot read the process table");

  const missing = TOOLS.filter((tool) => !Bun.which(tool));
  if (!options.argos) missing.unshift("argos (give --argos-bin)");
  if (missing.length > 0) log(`a real run still needs: ${missing.join(", ")}`);
  const starts = [0, ACT.scale, ACT.takeover, ACT.crash, ACT.maximize, ACT.end];
  const acts = STILLS_MS.map((still, i) => {
    check(starts[i] < still && still < starts[i + 1], `still ${i + 1} is not in its act`);
    return [starts[i] / 1000, starts[i + 1] / 1000];
  });
  console.log(JSON.stringify({ dry_run: "ok", ...options, acts, crewed: crewed / 1000, strokes: [...jobs.values()].flat().length, seconds: ACT.end / 1000, missing }));
}

let options: Options;
try {
  options = parseOptions(process.argv.slice(2));
} catch (error) {
  console.error(`demo: ${(error as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
try {
  if (options.dryRun) rehearse(options);
  else await main(options, options.argos!);
  process.exit(0);
} catch (error) {
  log((error as Error).message);
  process.exit(1);
}

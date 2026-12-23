/**
 * Records BLOOD ARENA live inside the real niri desktop: a control terminal on the left keeps niri's focus while
 * `argos attach --all` on the right starts close to one Chrome and draws back as it grows to eight, which write BLOOD
 * on one whiteboard, each in its own color. An operator takes one of them over, one session is killed without the
 * others noticing, and at the end the viewer fills the screen and its camera dives into one Chrome and slowly out again.
 *
 * It works on niri's empty trailing workspace only, stops at once when the picture would show anything else,
 * and always goes back to the workspace it started from. Whatever the control terminal shows is what the
 * commands really replied. The daemons and the first Chrome start before the film, so that it opens on a live
 * canvas; the terminal shows their commands while the film runs.
 *
 * The drawing driver follows run_demo.ts, which runs its own film when imported and therefore shares nothing.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { COLORS, DUEL_PATIENCE_MS, GATED, amends, duel, homeOf, lookAt, raid, signature, storm, victory, type Job } from "./arena.ts";
import { BLOOD, BOARD, BoardMirror, GATE, followBoard, type Point } from "./whiteboard_server.ts";

const USAGE = `usage: bun record_in_niri.ts [options]

  --argos-bin PATH         argos binary (default: argos on PATH)
  --out PATH               MP4 to write (default: ./argos-in-niri-raw.mp4); six stills go beside it
  --sessions N             argos sessions, at least 2 (default: 4)
  --chromes-per-session M  Chromes in each session (default: 2)
  --dry-run                check the options, tools and choreography, and leave niri alone
  --help                   print this text

Run it from a shell inside niri, and leave mouse and keyboard alone until it ends: it stops, and deletes
the film, when another workspace or a foreign window comes into the picture. Silence notifications first.
Needs niri, wf-recorder, google-chrome-stable, foot, dbus-run-session, ffmpeg and ffprobe on PATH.
`;

const TOOLS = ["niri", "wf-recorder", "google-chrome-stable", "foot", "tail", "dbus-run-session", "ffmpeg", "ffprobe"];
const HUMAN_CONTROL_LOCKED = -32002;
const CONTROL_TITLE = "argos control";
const VIEWER_APP_ID = "argos-attach";

/** Moments of the acts, in milliseconds on the choreography's clock. */
const ACT = { scale: 11_000, takeover: 24_000, crash: 35_000, bomb: 35_600, maximize: 44_000, tour: 45_000, end: 56_000 };
/** When the clock waits for windows that are not up yet. */
const HOLD_MS = ACT.takeover - 200;
/** The camera's way back in act 2, from Agent-1 to the whole canvas. */
const PULL_BACK = { from: ACT.scale + 300, to: ACT.takeover - 1_200 };
/** The camera's stations in act 5, on the viewer's clock from the moment it gets its track. */
const TOUR = { closeUp: 2_400, leave: 4_200, out: 10_000, end: 10_800 };
/** How close the camera goes to a Chrome that writes. */
const CLOSE_ZOOM = 1.25;
/** The stills: the signature, all at work, the locked window, the dead session, the close-up, the full canvas. */
const STILLS_MS = [10_200, HOLD_MS + 100, ACT.takeover + 3_600, ACT.bomb + 5_600, ACT.tour + TOUR.closeUp + 300, ACT.tour + TOUR.out + 300];
/** The act, from 1, that each still belongs to. */
const STILL_ACTS = [1, 2, 3, 4, 5, 5];
/** Vertical distance between two sessions on the viewer's canvas. */
const ROW_GAP = 64;
const STATISTICS_TITLE = "arena statistics";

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
  layout: { window_size: [width: number, height: number] };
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
  /** Its place on the session's own canvas. */
  canvas_x: number;
  canvas_y: number;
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
  #windows: WindowInfo[] = [];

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

  /** The session's windows; once it is killed, those it had. */
  async windows(): Promise<WindowInfo[]> {
    if (!this.killed) this.#windows = await this.rpc.call("windows");
    return this.#windows;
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

/** Those who are left after act 4. */
const SURVIVORS = [3, 4, 5, 6, 7, 8];
/** Agent-3's strokes from here on belong to the time after its takeover. */
const RESUMED_MS = ACT.takeover + 1_000;

/**
 * Agent-1 writes alone. Then everybody who opens writes in its own color and places, and Agent-3 starts a logo in the
 * middle, which it finishes when the operator gives it back. The kill stops two agents in the middle of a letter; the
 * survivors go on at full speed, also while the camera tours the canvas.
 */
const BATTLE: Job[] = [
  ...signature(1, 400, 1),
  ...duel(1, 2, ACT.scale + 2_200, ACT.bomb + 1_000, RESUMED_MS),
  ...duel(3, 4, ACT.scale + 4_300, ACT.takeover - 200, RESUMED_MS),
  ...duel(5, 6, ACT.scale + 6_500, ACT.crash, RESUMED_MS),
  ...duel(7, 8, ACT.scale + 8_800, ACT.crash, RESUMED_MS),
  raid(3, ACT.takeover + 100, 650),
  ...storm([4], ACT.takeover, ACT.crash, false),
  ...amends(3, RESUMED_MS, 2_400),
  ...storm(SURVIVORS, ACT.crash + 200, ACT.bomb + 3_600, false),
  ...victory(SURVIVORS, ACT.bomb + 3_800, 4_400),
  ...storm(SURVIVORS, ACT.maximize + 200, ACT.end - 400, false),
];

const mix = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const ease = (t: number) => {
  const u = Math.min(Math.max(t, 0), 1);
  return u * u * (3 - 2 * u);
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
    const ms = Math.max(until - start, 120);
    const phase = this.number * 2.4;
    const home: Point = [BOARD.w * (0.5 + 0.42 * Math.cos(phase)), BOARD.h * (0.5 + 0.4 * Math.sin(phase))];
    await this.follow(clock, ms, (t) => {
      const seconds = (start + t * ms) / 1000;
      const wander: Point = [home[0] + 80 * Math.sin(seconds * 1.1 + phase), home[1] + 50 * Math.cos(seconds * 1.5 + phase)];
      const joined = mix(from, wander, ease((t * ms) / 900));
      return end ? mix(joined, end, ease(1 - ((1 - t) * ms) / 700)) : joined;
    }, 30);
  }

  /** Draws through every point of `path` in `ms`, several at a time, because a frame is too short for one by one. */
  async trace(clock: Clock, ms: number, path: Point[]): Promise<void> {
    const start = clock.now();
    for (let next = start, drawn = 0; ; ) {
      const t = Math.min((clock.now() - start) / ms, 1);
      const reached = Math.floor(ease(t) * (path.length - 1));
      await Promise.all(path.slice(drawn + 1, reached + 1).map((point) => this.pointer("move", point)));
      if (t === 1) return;
      drawn = reached;
      next = Math.max(next + 1000 / 60, clock.now());
      await clock.at(next);
    }
  }

  async draw(clock: Clock, job: Job): Promise<void> {
    await this.key(job.blood ? "r" : "o"); // the ink
    await this.key(job.kind[0]); // p, b or a picks the tool
    await this.pointer("move", job.path[0]);
    await this.pointer("down", job.path[0]);
    if (job.kind === "pen") await this.trace(clock, job.ms, job.path);
    else await this.follow(clock, job.ms, (t) => mix(job.path[0], job.path[1], ease(t)));
    await this.pointer("up", job.path.at(-1)!);
    if (job.label === undefined) return;
    for (const letter of job.label) {
      await this.key(letter);
      await Bun.sleep(45);
    }
    await this.key("Return");
  }

  /** Does the jobs, then drifts until `until`. An agent whose session the demo killed just stops. */
  async perform(clock: Clock, jobs: Job[], until: number): Promise<void> {
    try {
      for (const job of jobs) {
        if (clock.now() > until - job.ms) break;
        if (job.duel && clock.now() > job.at + DUEL_PATIENCE_MS) continue;
        await this.drift(clock, job.at, job.path[0]);
        await this.draw(clock, job);
      }
      if (clock.now() < until) await this.drift(clock, until);
    } catch (error) {
      if (!this.session.killed) throw error;
    }
  }
}

/** Gives every agent its jobs. With fewer than eight agents, those present share the work. */
function assignJobs(agents: Agent[]): Map<Agent, Job[]> {
  const free = agents.filter((agent) => agent.name !== GATED);
  const jobs = new Map<Agent, Job[]>(agents.map((agent) => [agent, []]));
  for (const job of [...BATTLE].sort((a, b) => a.at - b.at)) {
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
    at: i === 0 ? ACT.scale + 700 : ACT.scale + 1_900 + (4_600 * (i - 1)) / Math.max(sessions.length - 2, 1),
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
  control.say(`${paint(BLOOD, "BLOOD ARENA", true)}  isolated desktops for AI agents`);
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
  control.say(`  ${paint(agent.color, agent.name)} writes BLOOD, by argos input`);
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
  control.act(`# 2. Everybody writes BLOOD: ${stages.length} compositors, ${agents.length + 1} Chromes`);
  await Promise.all(stages.map(async ({ at, session, agents, terminal }) => {
    await clock.at(at);
    // One after another, so that each window gets the same place in every run.
    for (const agent of agents) {
      control.command(`argos --session ${session.name} spawn google-chrome-stable`);
      const began = performance.now();
      await openChrome(agent, url);
      await agent.calibrate(observer);
      const seconds = ((performance.now() - began) / 1000).toFixed(1);
      control.say(`  ${paint(agent.color, agent.name)} joins from ${session.name} after ${seconds} s`);
      join(agent);
    }
    if (terminal) {
      control.command(`argos --session ${session.name} spawn foot`);
      await openTerminal(session, url);
    }
  }));
  const windows = await Promise.all(stages.map(({ session }) => session.windows()));
  control.say(`  ${paint(GREEN, String(windows.flat().length), true)} windows in ${stages.length} sessions, on one canvas`);
  await showFocus(control);
}

/** Act 3: once the agent has drawn its drop, it hands its window over, and the operator passes the gate and gives it back. */
async function takeover(clock: Clock, control: Control, observer: Observer, url: string, agent: Agent, raided?: Promise<void>): Promise<void> {
  const { session, win } = agent;
  const win_id = win.win_id;
  const id = String(win_id);
  const isLocked = async () => {
    return (await session.windows()).find((w) => w.win_id === win_id)!.human_control;
  };

  await clock.at(ACT.takeover);
  const viewer = await Rpc.open(session.socket("admin"));
  await viewer.call("viewer_attach");
  await clock.at(ACT.takeover + 200);
  control.act(`# 3. ${agent.name} needs approval -> human operator`);
  control.command("argos attach --all --follow-handoff", "right");
  await clock.at(ACT.takeover + 1_000);
  await raided;
  await fetch(new URL("/gate-request", url), { method: "POST", body: JSON.stringify({ user: agent.name }) });
  await session.waitWindow(`| ${agent.name} | GATE`);
  const reason = "approval needed";
  control.command(`argos --session ${session.name} handoff ${id} \\`);
  control.say(`    --reason "${reason}"`);
  const handoff = session.run("handoff", id, "--reason", reason, "--timeout-ms", "60000");
  handoff.catch(() => {}); // reported where it is awaited
  await poll(5_000, "the handoff's lock", isLocked);
  control.say(`  ${paint(ORANGE, "window locked, waiting for the operator")}`);

  // The agent goes on, and all its input bounces off the lock.
  for (const [at, target] of [[2_500, [280, 400]], [3_100, [330, 330]]] as [number, Point][]) {
    await clock.at(ACT.takeover + at);
    const [x, y] = agent.pixel(target).map((v) => String(Math.round(v)));
    control.command(`argos --session ${session.name} click ${id} ${x} ${y}`);
    const { error } = await session.cli("click", id, x, y);
    check(error?.code === HUMAN_CONTROL_LOCKED, `agent input during the handoff gave ${JSON.stringify(error ?? "a result")}`);
    control.say(`  ${paint(RED, `ERROR ${error.code}: HumanControlLocked`, true)}`);
  }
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
  control.say(`  ${paint(GREEN, "resumed!", true)} ${agent.name} finishes its BLOOD`);
  log(`the operator gave ${agent.name} back at ${Math.round(clock.now())} ms`);
}

/** Act 4: one daemon dies the hard way. Its children go to `orphans`, because nobody else would end them. */
async function dropBomb(clock: Clock, control: Control, sessions: Session[], orphans: Set<string>): Promise<void> {
  await clock.at(ACT.crash);
  control.act("# 4. Kill session 1 mid-letter (SIGKILL)");
  const [doomed, ...survivors] = sessions;
  const { pid } = doomed.daemon!;
  await clock.at(ACT.bomb);
  control.command(`kill -9 ${pid}`, doomed.name);
  for (const process of descendants(pid)) orphans.add(identity(process));
  await doomed.windows(); // the viewer goes on showing them
  doomed.killed = true;
  process.kill(pid, "SIGKILL");
  await within(2_000, `the end of ${doomed.name}`, doomed.daemon!.exited);
  control.say(`  ${paint(RED, `${doomed.name}: dead`, true)}`);
  await clock.at(ACT.bomb + 1_200);
  const windows = await Promise.all(survivors.map((session) => session.windows()));
  const names = survivors.length === 1 ? survivors[0].name : `${survivors[0].name}..${sessions.length}`;
  control.say(`  ${paint(GREEN, `${names}: alive`, true)} (${windows.flat().length} windows)`);
}

interface CameraKeyframe {
  at_ms: number;
  center_x: number;
  center_y: number;
  zoom: number;
  ease: "Linear" | "CubicInOut" | "QuintOut";
}

/** What `--camera-track` reads: CameraTrack in camera.blood. */
interface CameraTrack {
  keyframes: CameraKeyframe[];
}

interface Tile {
  row: number;
  win_id: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The view of the whole canvas in a viewer of `viewport` pixels. */
function overviewOf(tiles: Tile[], [width, height]: [number, number]) {
  const [x0, y0] = [Math.min(...tiles.map((t) => t.x)), Math.min(...tiles.map((t) => t.y))];
  const [x1, y1] = [Math.max(...tiles.map((t) => t.x + t.w)), Math.max(...tiles.map((t) => t.y + t.h))];
  const MARGIN = 32; // what the viewer's overview leaves around the canvas
  return {
    center_x: (x0 + x1) / 2,
    center_y: (y0 + y1) / 2,
    zoom: Math.min((width - 2 * MARGIN) / (x1 - x0), (height - 2 * MARGIN) / (y1 - y0), 1),
  };
}

/** A close view of `spot`, in pixels of the window on `tile`. */
const closeTo = (tile: Tile, [x, y]: Point, [width, height]: [number, number]) =>
  ({ ...lookAt([tile.x + x, tile.y + y], tile, { w: width / CLOSE_ZOOM, h: height / CLOSE_ZOOM }), zoom: CLOSE_ZOOM });

/** The camera close to `spot` in the first Chrome, for act 1. */
const planOpening = (first: WindowInfo, spot: Point, viewport: [number, number]): CameraTrack =>
  ({ keyframes: [{ at_ms: 0, ...closeTo(tileOf(first), spot, viewport), ease: "Linear" }] });

const tileOf = (w: WindowInfo, row = 0, top = 0): Tile =>
  ({ row, win_id: w.win_id, x: w.canvas_x, y: top + w.canvas_y, w: w.width, h: w.height });

/**
 * The slow way back of act 2, from the opening to a canvas of `rows` by `columns` windows. Most of them do not exist
 * yet, so it takes them to be as large as the first.
 */
function planPullBack(first: WindowInfo, spot: Point, rows: number, columns: number, viewport: [number, number]): CameraTrack {
  const GAP = 24;
  const last = { ...tileOf(first), x: (columns - 1) * (first.width + GAP), y: (rows - 1) * (first.height + ROW_GAP) };
  return {
    keyframes: [
      { at_ms: 0, ...closeTo(tileOf(first), spot, viewport), ease: "Linear" },
      { at_ms: PULL_BACK.to - PULL_BACK.from, ...overviewOf([tileOf(first), last], viewport), ease: "CubicInOut" },
    ],
  };
}

/**
 * The flight of act 5 for a viewer of `viewport` pixels: from the whole canvas close to `spot` in the window of
 * `star`, and slowly out again. `rows` holds every session's windows, which the viewer stacks.
 */
function planTour(rows: WindowInfo[][], star: { row: number; win_id: number; spot: Point }, viewport: [number, number]): CameraTrack {
  let top = 0;
  const tiles = rows.flatMap((windows, row) => {
    const y = top;
    if (windows.length > 0) top += Math.max(...windows.map((w) => w.canvas_y + w.height)) + ROW_GAP;
    return windows.map((w) => tileOf(w, row, y));
  });
  const tile = tiles.find((t) => t.row === star.row && t.win_id === star.win_id);
  check(tile, "the window for the close-up is gone");
  const overview = overviewOf(tiles, viewport);
  const closeUp = closeTo(tile, star.spot, viewport);
  return {
    keyframes: [
      { at_ms: 0, ...overview, ease: "CubicInOut" },
      { at_ms: TOUR.closeUp, ...closeUp, ease: "CubicInOut" },
      { at_ms: TOUR.leave, ...closeUp, ease: "Linear" },
      { at_ms: TOUR.out, ...overview, ease: "CubicInOut" },
      { at_ms: TOUR.end, ...overview, ease: "Linear" },
    ],
  };
}

/** Gives the viewer a track, which it plays at once. Renamed into place, so that the viewer never reads half of one. */
function playTrack(trackPath: string, track: CameraTrack): void {
  writeFileSync(`${trackPath}.new`, JSON.stringify(track, null, 2));
  renameSync(`${trackPath}.new`, trackPath);
}

/** The size of a niri window in pixels. */
async function sizeOf(window: number): Promise<[number, number]> {
  return (await niriWindows()).find((w) => w.id === window)!.layout.window_size;
}

/** Act 5: the canvas takes the whole screen, and its camera flies the track that appears at `trackPath`. */
async function flyTour(clock: Clock, control: Control, sessions: Session[], star: Agent, viewer: number, trackPath: string): Promise<void> {
  await clock.at(ACT.maximize - 1_300);
  control.act("# 5. Fly over the live canvas inside niri");
  control.command("niri msg action maximize-column");
  await clock.at(ACT.maximize);
  await focusWindow(viewer);
  await niriAction("maximize-column");
  await clock.at(ACT.tour); // niri's animation has ended
  checkRunning();
  const [rows, viewport] = await Promise.all([Promise.all(sessions.map((session) => session.windows())), sizeOf(viewer)]);
  const spot = star.pixel(homeOf(star.number));
  playTrack(trackPath, planTour(rows, { row: sessions.indexOf(star.session), win_id: star.win.win_id, spot }, viewport));
  log(`the camera flies over ${viewport.join("x")} pixels from ${Math.round(clock.now())} ms on`);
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
  const page = new URL("/", url);
  page.search = new URLSearchParams({ user: agent.name, color: agent.color }).toString();
  await agent.session.run("spawn", "google-chrome-stable", page.toString(), "--window-size=900,560",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync");
  // The page names its state in the title once a frame shows it.
  agent.win = await agent.session.waitWindow(`| ${agent.name} | LIVE`);
}

/** Opens a terminal with the whiteboard's live statistics. */
async function openTerminal(session: Session, url: string): Promise<void> {
  checkRunning();
  await session.run("spawn", "foot", ...FOOT_STYLE, `--title=${STATISTICS_TITLE}`, "--font=monospace:size=20",
    "--override=pad=24x24", process.execPath, BOARD_SCRIPT, "watch", url);
  await session.waitWindow(STATISTICS_TITLE);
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

/** How evenly the frames of the film follow each other. */
async function measureGaps(out: string) {
  const packets = await capture(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "default=nw=1:nk=1", out]);
  const times = packets.trim().split("\n").map(Number).sort((a, b) => a - b);
  check(times.length > 1 && times.every(Number.isFinite), "the film has no frames");
  const gaps = times.slice(1).map((time, i) => (time - times[i]) * 1000);
  const round = (ms: number) => Math.round(ms * 100) / 100;
  return {
    avg_gap_ms: round(gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length),
    max_gap_ms: round(Math.max(...gaps)),
    gt20ms: gaps.filter((gap) => gap > 20).length,
  };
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
  return { seconds, fps: Math.round((frames / per) * 10) / 10, ...(await measureGaps(out)), width: video.width, height: video.height, pix_fmt: video.pix_fmt, stills };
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
    const trackPath = join(base, "tour.json");
    viewer = Bun.spawn([argos, "attach", "--all", "--runtime-dir", join(base, "argos"),
      "--sessions", sessions.map((session) => session.name).join(","), "--fps", "60", "--width", "1600", "--height", "1000",
      "--follow-handoff", "--camera-track", trackPath],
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
    const viewport = await sizeOf(right.id);
    const spot = first.pixel(homeOf(first.number));
    playTrack(trackPath, planOpening(first.win, spot, viewport));
    await Bun.sleep(800); // the camera gets there before the film begins

    guard = guardPicture(output, target.id, new Set([left.id, right.id]), (what) => {
      if (stopping || intruded) return;
      intruded = true;
      broken.reject(new Error(`${what}, so the recording stops`));
    });
    await Bun.sleep(200);
    checkRunning();
    check(!intruded, "the picture is not the demo's alone");

    rmSync(options.out, { force: true });
    // 60 frames in every second, whether the screen changed or not. yuv420p, because most players refuse what x264
    // makes of a desktop's full chroma.
    const film = Bun.spawn(["wf-recorder", "-y", "-o", output, "-f", options.out, "-r", "60", "-D", "-c", "libx264", "-x", "yuv420p",
      "-p", "preset=ultrafast", "-p", "tune=zerolatency", "-p", "crf=18"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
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
    const jobs = assignJobs(agents);
    const gated = agents.find((agent) => agent.name === GATED)!;
    const performers: Promise<void>[] = [];
    const begin = (agent: Agent, own = jobs.get(agent)!, until = ACT.end) => {
      const performer = agent.perform(clock, own, until);
      performer.catch(broken.reject); // at once, though it is awaited only at the end
      performers.push(performer);
      return performer;
    };
    begin(first);
    let complete = false;
    let raided: Promise<void> | undefined;
    const crew = scaleOut(clock, control, observer, planStages(sessions, agents), url, (agent) => {
      if (agent === gated) raided = begin(agent, jobs.get(agent)!.filter((job) => job.at < RESUMED_MS), RESUMED_MS);
      else begin(agent);
    }).then(() => { complete = true; });
    const star = agents.find((agent) => agent.number > 3 && agent.session !== sessions[0]) ?? agents.at(-1)!;
    await Promise.all([
      introduce(clock, control, first, url),
      crew,
      clock.at(PULL_BACK.from).then(() =>
        playTrack(trackPath, planPullBack(first.win, spot, sessions.length, options.chromesPerSession + 1, viewport))),
      clock.at(HOLD_MS).then(async () => {
        if (complete) return;
        log("the choreography waits for the last windows");
        await clock.hold(crew);
      }),
      crew.then(async () => {
        await takeover(clock, control, observer, url, gated, raided);
        begin(gated, jobs.get(gated)!.filter((job) => job.at >= RESUMED_MS));
      }),
      dropBomb(clock, control, sessions, orphans),
      flyTour(clock, control, sessions, star, right.id, trackPath),
    ]);
    await Promise.all(performers);
    await clock.at(ACT.end);
    await finishRecording(film);

    const planned = [...jobs.values()].flat().length;
    const drawn = [...observer.board.strokes.values()].filter((stroke) => stroke.done).length;
    log(`recorded; ${drawn} of ${planned} strokes finished, ${observer.board.splashes} clashes`);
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
  const jobs = assignJobs(agents);
  // When each agent can start to draw, if every window takes WINDOW_MS to open.
  const WINDOW_MS = 1_300;
  const joins = new Map<Agent, number>([[agents[0], 0]]);
  let crewed = 0;
  for (const stage of planStages(sessions, agents)) {
    stage.agents.forEach((agent, i) => joins.set(agent, stage.at + (i + 1) * WINDOW_MS));
    crewed = Math.max(crewed, stage.at + (stage.agents.length + Number(stage.terminal)) * WINDOW_MS);
  }
  const RESUMED = ACT.takeover + 8_500; // when the operator gives the window back
  if (crewed > HOLD_MS) log(`with ${agents.length} Chromes, the film waits for windows before act 3`);
  let dropped = 0;
  for (const [agent, own] of jobs) {
    let free = joins.get(agent)!;
    for (const job of own) {
      check(job.path.every(([x, y]) => x >= 0 && x <= BOARD.w && y >= 0 && y <= BOARD.h), `${agent.name} draws off the board`);
      if (agent.name === GATED && job.at >= RESUMED_MS) free = Math.max(free, RESUMED);
      if (job.duel && free > job.at + DUEL_PATIENCE_MS) {
        dropped += 1;
        continue;
      }
      const start = Math.max(job.at, free + 120);
      free = start + job.ms + 60 * (job.label?.length ?? 0) + 100;
      // With fewer agents each has more to do, and the killed ones finish nothing after the bomb.
      if (agents.length < 8 || (agent.session === sessions[0] && job.at >= ACT.crash)) continue;
      const due = agent.name === GATED && job.at === RESUMED_MS ? RESUMED : job.at;
      // What began in act 2 goes on through act 3, for all but the gated agent.
      const ends = [ACT.scale, ...(agent.name === GATED ? [RESUMED_MS] : []), ACT.crash, ACT.maximize, ACT.end];
      const end = ends.find((moment) => due < moment)!;
      check(free <= end + 300, `${agent.name}'s stroke of ${job.at} ms ends only at ${Math.round(free)} ms`);
    }
  }
  const window = (win_id: number, title: string, canvas_x: number): WindowInfo =>
    ({ win_id, title, width: 1312, height: 842, canvas_x, canvas_y: 0, human_control: false });
  const row = [window(1, "a", 0), window(2, "b", 1336), window(3, STATISTICS_TITLE, 2672)];
  const track = planTour([row, row, row, row], { row: 1, win_id: 2, spot: [656, 500] }, [2528, 1384]);
  const [out, closeUp, leave, back, hold] = track.keyframes;
  check(out.zoom < 0.5 && back.zoom === out.zoom && hold.zoom === out.zoom, "the tour must begin and end with the whole canvas");
  check(closeUp.zoom === CLOSE_ZOOM && leave.center_x === closeUp.center_x && leave.zoom === closeUp.zoom, "the tour must rest close to the star");
  const opening = planOpening(row[0], [656, 360], [1210, 1034]);
  const pullBack = planPullBack(row[0], [656, 360], 4, 3, [1210, 1034]);
  check(opening.keyframes[0].center_y === pullBack.keyframes[0].center_y && opening.keyframes[0].zoom === pullBack.keyframes[0].zoom,
    "the way back must begin where the opening rests");
  const whole = planTour([row, row, row, row], { row: 1, win_id: 2, spot: [656, 500] }, [1210, 1034]).keyframes[0];
  check(pullBack.keyframes[1].zoom === whole.zoom && pullBack.keyframes[1].center_x === whole.center_x && pullBack.keyframes[1].center_y === whole.center_y,
    "the way back must end with the whole canvas");
  check(ACT.scale <= PULL_BACK.from && PULL_BACK.to < HOLD_MS, "the way back must end within act 2");
  check(track.keyframes.every((k, i) => i === 0 || k.at_ms > track.keyframes[i - 1].at_ms), "the tour's moments must rise");
  check(ACT.tour + hold.at_ms <= ACT.end, "the tour must end within the film");
  check(processes().some(({ pid }) => pid === process.pid), "cannot read the process table");

  const missing = TOOLS.filter((tool) => !Bun.which(tool));
  if (!options.argos) missing.unshift("argos (give --argos-bin)");
  if (missing.length > 0) log(`a real run still needs: ${missing.join(", ")}`);
  const starts = [0, ACT.scale, ACT.takeover, ACT.crash, ACT.maximize, ACT.end];
  STILLS_MS.forEach((still, i) => {
    const act = STILL_ACTS[i];
    check(starts[act - 1] < still && still < starts[act], `still ${i + 1} is not in act ${act}`);
  });
  const acts = starts.slice(1).map((to, i) => [starts[i] / 1000, to / 1000]);
  console.log(JSON.stringify({ dry_run: "ok", ...options, acts, crewed: crewed / 1000, strokes: [...jobs.values()].flat().length, dropped, pull_back: pullBack, track, seconds: ACT.end / 1000, missing }));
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

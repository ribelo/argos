/**
 * BLOOD ARENA, a local multiplayer whiteboard: one loopback HTTP server, one self-contained page, no dependencies.
 * Where a stroke hits another user's, the board splashes. Who writes where they wrote before replaces the old stroke.
 *
 *   bun whiteboard_server.ts            serve on 127.0.0.1:$PORT (a free port by default)
 *   bun whiteboard_server.ts watch URL  show the live state of a running board in a terminal
 *
 * Everything on the board is in board units (BOARD), so every window shows the same picture at any size.
 */

export const BOARD = { w: 1280, h: 720 };

/** Board positions of the gate's controls, for scripts that operate it with a real pointer. */
export const GATE = { code: { x: 640, y: 374 }, confirm: { x: 640, y: 438 } };

/** The crimson of Blood's logo and of all splashes, and the ink that key r picks. */
export const BLOOD = "#dc1f3a";

export type Point = [x: number, y: number];
export type StrokeKind = "pen" | "box" | "arrow";
export type GateState = "none" | "pending" | "verified";

export interface Stroke {
  id: string;
  user: string;
  color: string;
  kind: StrokeKind;
  /** pen: the whole path; box: two opposite corners; arrow: tail and head. */
  points: Point[];
  label: string;
  done: boolean;
}

/** A change to a stroke: `points` replace everything from index `from` on. */
export interface StrokeDelta extends Stroke {
  from: number;
}

/** Where a stroke hit one of another user. Every window draws the same drops from `seed`. */
export interface Splash {
  /** The stroke that hit. */
  stroke: string;
  at: Point;
  /** The direction of the blow, in radians. */
  angle: number;
  seed: number;
}

export interface Peer {
  user: string;
  color: string;
  gate: GateState;
  cursor: Point | null;
}

export interface Snapshot {
  strokes: Stroke[];
  splashes: Splash[];
  peers: Peer[];
}

export type BoardEvent =
  | { event: "snapshot"; data: Snapshot }
  | { event: "stroke"; data: StrokeDelta }
  | { event: "splash"; data: Splash }
  | { event: "cursor"; data: { user: string; x: number; y: number } }
  | { event: "peer"; data: { online: true; peer: Peer } | { online: false; user: string } }
  | { event: "gate"; data: { user: string; gate: GateState } };

/** Applies a delta and returns whether it fitted. The page runs this same function. */
function applyStroke(strokes: Map<string, Stroke>, delta: StrokeDelta): boolean {
  const known = strokes.get(delta.id);
  if (delta.from > (known ? known.points.length : 0)) return false;
  const { from, ...stroke } = delta;
  strokes.set(delta.id, { ...stroke, points: [...(known ? known.points.slice(0, from) : []), ...delta.points] });
  return true;
}

/** A client's copy of the board, kept current by the events of `/events`. */
export class BoardMirror {
  readonly strokes = new Map<string, Stroke>();
  readonly peers = new Map<string, Peer>();
  splashes = 0;

  apply(message: BoardEvent): void {
    switch (message.event) {
      case "snapshot":
        this.strokes.clear();
        this.peers.clear();
        this.splashes = message.data.splashes.length;
        for (const stroke of message.data.strokes) this.strokes.set(stroke.id, stroke);
        for (const peer of message.data.peers) this.peers.set(peer.user, peer);
        break;
      case "stroke":
        applyStroke(this.strokes, message.data);
        break;
      case "splash":
        this.splashes += 1;
        break;
      case "cursor": {
        const peer = this.peers.get(message.data.user);
        if (peer) peer.cursor = [message.data.x, message.data.y];
        break;
      }
      case "peer":
        if (message.data.online) this.peers.set(message.data.peer.user, message.data.peer);
        else this.peers.delete(message.data.user);
        break;
      case "gate": {
        const peer = this.peers.get(message.data.user);
        if (peer) peer.gate = message.data.gate;
        break;
      }
    }
  }
}

/** Follows `/events` of the board at `url` as an observer, which is not counted as a peer. */
export async function* followBoard(url: string, signal?: AbortSignal): AsyncGenerator<BoardEvent> {
  const response = await fetch(new URL("/events", url), { signal });
  if (!response.ok || !response.body) throw new Error(`GET /events: HTTP ${response.status}`);
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const messages = pending.split("\n\n");
    pending = messages.pop()!;
    for (const message of messages) {
      const [, event, data] = /^event: (.*)\ndata: (.*)$/.exec(message)!;
      yield { event, data: JSON.parse(data) } as BoardEvent;
    }
  }
}

class BadRequest extends Error {}

function check(ok: boolean, detail: string): asserts ok {
  if (!ok) throw new BadRequest(detail);
}

const isName = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
const isColor = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
const isPoint = (v: unknown): v is Point => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite);

function parseStroke(body: any): StrokeDelta {
  const { id, user, color, kind, points, from = 0, label = "", done = true } = body;
  check(isName(id), "id must be a short string");
  check(isName(user), "user must be a short string");
  check(isColor(color), "color must be #rrggbb");
  check(kind === "pen" || kind === "box" || kind === "arrow", "kind must be pen, box or arrow");
  check(Array.isArray(points) && points.every(isPoint), "points must be [x, y] pairs");
  check(Number.isInteger(from) && from >= 0, "from must be a point index");
  check(typeof label === "string" && label.length <= 64, "label must be a short string");
  check(typeof done === "boolean", "done must be a boolean");
  return { id, user, color, kind, points, from, label, done };
}

/** A stroke's line: a box is its outline. */
function outline({ kind, points }: Stroke): Point[] {
  if (kind !== "box" || points.length < 2) return points;
  const [[ax, ay], [bx, by]] = points;
  return [[ax, ay], [bx, ay], [bx, by], [ax, by], [ax, ay]];
}

/** Lines closer than this touch, because a pen's line is 7 units wide. */
const TOUCH = 8;

/** Where segment `ab` crosses `cd`, or its end when that comes close to `cd`. */
function hit(a: Point, b: Point, c: Point, d: Point): Point | null {
  const [rx, ry, sx, sy, qx, qy] = [b[0] - a[0], b[1] - a[1], d[0] - c[0], d[1] - c[1], c[0] - a[0], c[1] - a[1]];
  const cross = rx * sy - ry * sx;
  if (cross !== 0) {
    const t = (qx * sy - qy * sx) / cross;
    const u = (qx * ry - qy * rx) / cross;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return [a[0] + t * rx, a[1] + t * ry];
  }
  const length = sx * sx + sy * sy;
  const v = length === 0 ? 0 : Math.min(Math.max(((b[0] - c[0]) * sx + (b[1] - c[1]) * sy) / length, 0), 1);
  return Math.hypot(b[0] - c[0] - v * sx, b[1] - c[1] - v * sy) < TOUCH ? b : null;
}

/** How many of the latest strokes can still be hit. */
const RECENT_STROKES = 60;
/** The least distance between two splashes of one stroke. */
const SPLASH_GAP = 60;

/** The new splashes that `delta` causes, which `strokes` already holds. Boxes and arrows hit when they are done. */
function findSplashes(strokes: Map<string, Stroke>, splashes: Splash[], delta: StrokeDelta): Splash[] {
  const stroke = strokes.get(delta.id)!;
  if (stroke.kind !== "pen" && !stroke.done) return [];
  const line = stroke.kind === "pen" ? stroke.points.slice(Math.max(delta.from - 1, 0)) : outline(stroke);
  const near = splashes.filter((splash) => splash.stroke === stroke.id);
  const found: Splash[] = [];
  const rivals = [...strokes.values()].slice(-RECENT_STROKES).filter((other) => other.user !== stroke.user).map(outline);
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const [left, right] = [Math.min(a[0], b[0]) - TOUCH, Math.max(a[0], b[0]) + TOUCH];
    const [top, bottom] = [Math.min(a[1], b[1]) - TOUCH, Math.max(a[1], b[1]) + TOUCH];
    for (const rival of rivals) {
      for (let j = 1; j < rival.length; j++) {
        const [c, d] = [rival[j - 1], rival[j]];
        if ((c[0] < left && d[0] < left) || (c[0] > right && d[0] > right)) continue;
        if ((c[1] < top && d[1] < top) || (c[1] > bottom && d[1] > bottom)) continue;
        const at = hit(a, b, c, d);
        if (!at || near.some((splash) => Math.hypot(splash.at[0] - at[0], splash.at[1] - at[1]) < SPLASH_GAP)) continue;
        const splash = { stroke: stroke.id, at, angle: Math.atan2(b[1] - a[1], b[0] - a[0]), seed: splashes.length + found.length + 1 };
        near.push(splash);
        found.push(splash);
      }
    }
  }
  return found;
}

export function serveBoard(port: number) {
  const strokes = new Map<string, Stroke>();
  const splashes: Splash[] = [];
  const peers = new Map<string, Peer & { connections: number }>();
  const verified = new Set<string>();
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const encode = (message: BoardEvent) =>
    encoder.encode(`event: ${message.event}\ndata: ${JSON.stringify(message.data)}\n\n`);
  const broadcast = (message: BoardEvent) => {
    const bytes = encode(message);
    for (const client of clients) client.enqueue(bytes);
  };
  const publicPeer = ({ user, color, gate, cursor }: Peer): Peer => ({ user, color, gate, cursor });
  const snapshot = (): Snapshot => ({
    strokes: [...strokes.values()],
    splashes,
    peers: [...peers.values()].map(publicPeer),
  });

  function events(request: Request, query: URLSearchParams): Response {
    const user = query.get("user");
    const color = query.get("color") ?? "#a7c080";
    check(user === null || isName(user), "user must be a short string");
    check(isColor(color), "color must be #rrggbb");
    let leave = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (user !== null) {
          const gate = verified.has(user) ? "verified" : query.get("gate") === "1" ? "pending" : "none";
          const known = peers.get(user);
          const peer = { user, color, gate, cursor: known?.cursor ?? null, connections: (known?.connections ?? 0) + 1 } as const;
          peers.set(user, { ...peer });
          broadcast({ event: "peer", data: { online: true, peer: publicPeer(peer) } });
        }
        controller.enqueue(encode({ event: "snapshot", data: snapshot() }));
        clients.add(controller);
        leave = () => {
          if (!clients.delete(controller) || user === null) return;
          const peer = peers.get(user)!;
          peer.connections -= 1;
          if (peer.connections > 0) return;
          peers.delete(user);
          // Nobody will finish what a closed window left open.
          for (const stroke of strokes.values()) {
            if (stroke.user !== user || stroke.done) continue;
            stroke.done = true;
            broadcast({ event: "stroke", data: { ...stroke, from: stroke.points.length, points: [] } });
          }
          broadcast({ event: "peer", data: { online: false, user } });
        };
        request.signal.addEventListener("abort", () => leave());
      },
      cancel: () => leave(),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (route === "GET /") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (route === "GET /state") return Response.json(snapshot());
    if (route === "GET /events") return events(request, url.searchParams);
    if (request.method !== "POST") return new Response("not found\n", { status: 404 });

    const body: any = await request.json().catch(() => null);
    check(typeof body === "object" && body !== null, "the body must be a JSON object");
    switch (url.pathname) {
      case "/stroke": {
        const delta = parseStroke(body);
        check(applyStroke(strokes, delta), "from lies past the end of the stroke");
        broadcast({ event: "stroke", data: delta });
        for (const splash of findSplashes(strokes, splashes, delta)) {
          splashes.push(splash);
          broadcast({ event: "splash", data: splash });
        }
        break;
      }
      case "/cursor": {
        const { user, x, y } = body;
        check(isName(user) && isPoint([x, y]), "a cursor needs user, x and y");
        const peer = peers.get(user);
        if (peer) peer.cursor = [x, y];
        broadcast({ event: "cursor", data: { user, x, y } });
        break;
      }
      case "/gate-request":
      case "/gate-clear": {
        const { user } = body;
        check(isName(user), "user must be a short string");
        const gate = url.pathname === "/gate-clear" ? "verified" : "pending";
        if (gate === "verified") verified.add(user);
        else verified.delete(user);
        const peer = peers.get(user);
        if (peer) peer.gate = gate;
        broadcast({ event: "gate", data: { user, gate } });
        break;
      }
      default:
        return new Response("not found\n", { status: 404 });
    }
    return Response.json({ ok: true });
  }

  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(request) {
      try {
        return await handle(request);
      } catch (error) {
        if (error instanceof BadRequest) return Response.json({ error: error.message }, { status: 400 });
        throw error;
      }
    },
  });
}

/** Redraws a small dashboard whenever the board changes, at most ten times a second. */
async function watchBoard(url: string): Promise<void> {
  const board = new BoardMirror();
  const paint = (hex: string, text: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
    return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
  };
  let events = 0;
  let queued = false;
  const draw = () => {
    queued = false;
    const strokes = [...board.strokes.values()];
    const points = strokes.reduce((sum, stroke) => sum + stroke.points.length, 0);
    const rows = [...board.peers.values()]
      .sort((a, b) => a.user.localeCompare(b.user, "en", { numeric: true }))
      .map(({ user, color, gate, cursor }) => {
        const own = strokes.filter((stroke) => stroke.user === user);
        const at = cursor ? cursor.map((v) => String(Math.round(v)).padStart(5)).join("") : "    -    -";
        const state = gate === "pending" ? paint("#e69875", "handoff") : own.some((s) => !s.done) ? "drawing" : "";
        return ` ${paint(color, "●")} ${user.padEnd(10)}${String(own.length).padStart(3)}  ${at}  ${state}`;
      });
    const lines = [
      paint(BLOOD, " BLOOD ARENA") + paint("#859289", "  /events"),
      "",
      ` peers ${paint("#a7c080", String(board.peers.size))}   strokes ${paint("#a7c080", String(strokes.length))}`,
      ` clashes ${paint(BLOOD, String(board.splashes))}   points ${points}   events ${events}`,
      "",
      paint("#859289", "   agent   strokes  cursor"),
      ...rows,
    ];
    process.stdout.write("\x1b[?25l\x1b[H" + lines.map((line) => line + "\x1b[K").join("\r\n") + "\x1b[J");
  };
  for await (const message of followBoard(url)) {
    board.apply(message);
    events += 1;
    if (!queued) {
      queued = true;
      setTimeout(draw, 100);
    }
  }
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>BLOOD ARENA</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: #1e2326; color: #d3c6aa;
    font: 18px/1 "JetBrains Mono", "DejaVu Sans Mono", ui-monospace, monospace; }
  #bar { height: 56px; padding: 0 18px; display: flex; align-items: center; gap: 26px;
    background: #272e33; border-bottom: 1px solid #374145; white-space: nowrap; }
  #brand b { display: block; color: ${BLOOD}; font-size: 20px; letter-spacing: 3px; }
  #brand small { display: block; margin-top: 6px; color: #859289; font-size: 12px; }
  #me { display: flex; align-items: center; gap: 10px; font-weight: bold; }
  #dot { width: 14px; height: 14px; border-radius: 50%; }
  #note { color: #a7c080; }
  #note.pending { color: #e69875; }
  #tool { margin-left: auto; color: #859289; }
  #stage { position: absolute; inset: 56px 0 0 0; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #board { cursor: none; touch-action: none; }
  #cursors { pointer-events: none; }
  #gate { position: absolute; inset: 0; background: rgba(20, 24, 26, .6); }
  #gate[hidden] { display: none; }
  #card { position: absolute; width: 460px; height: 260px; transform-origin: 0 0;
    background: #272e33; border: 2px solid #e69875; }
  #card > * { position: absolute; left: 40px; width: 376px; margin: 0; font: inherit; }
  #card h1 { top: 34px; font-size: 21px; font-weight: bold; color: #e69875; }
  #card p { top: 74px; font-size: 15px; color: #9da9a0; }
  #gate-code { top: 118px; height: 48px; padding: 0 14px; color: #d3c6aa; background: #1e2326;
    border: 1px solid #4f585e; outline: none; }
  #gate-code:focus { border-color: #e69875; }
  #gate-confirm { top: 184px; height: 44px; border: 0; background: #e69875; color: #1e2326; font-weight: bold; }
</style>
</head>
<body>
<div id="bar">
  <span id="brand"><b>BLOOD ARENA</b><small>8 isolated Chromes · 1 shared canvas</small></span>
  <span id="me"><span id="dot"></span><span id="name"></span></span>
  <span id="peers"></span><span id="strokes"></span><span id="clashes"></span><span id="note"></span>
  <span id="tool"></span>
</div>
<div id="stage">
  <canvas id="paper"></canvas>
  <canvas id="board"></canvas>
  <div id="gate" hidden>
    <form id="card" autocomplete="off">
      <h1>OPERATOR HANDOFF REQUIRED</h1>
      <p id="gate-hint">The agent is paused until you approve.</p>
      <input id="gate-code" placeholder="Enter approval code" autocomplete="off" spellcheck="false">
      <button id="gate-confirm">Approve &amp; Resume</button>
    </form>
  </div>
  <canvas id="cursors"></canvas>
</div>
<script>
"use strict";
const BOARD = ${JSON.stringify(BOARD)};
${applyStroke}
const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const me = query.get("user") || "Guest-" + crypto.randomUUID().slice(0, 4);
const color = query.get("color") || "#a7c080";
const FONT = getComputedStyle(document.body).fontFamily;
const TOOLS = { p: "pen", b: "box", a: "arrow" };
const BLOOD = "${BLOOD}";
const INKS = { r: BLOOD, o: color };

const strokes = new Map();
const splashes = [];
const peers = new Map();
let gate = query.get("gate") === "1" ? "pending" : "none";
let connected = false;
let tool = "pen", ink = color;
let view = { scale: 1, x: 0, y: 0 };
let boardStale = true, cursorsStale = true, frameAsked = false;

function invalidate(board, cursors) {
  boardStale ||= board;
  cursorsStale ||= cursors;
  if (!frameAsked) { frameAsked = true; requestAnimationFrame(frame); }
}

function frame() {
  frameAsked = false;
  const flying = fresh.length > 0;
  if (boardStale) drawBoard();
  if (cursorsStale || flying) drawCursors();
  boardStale = cursorsStale = false;
  if (flying) settleSplashes();
}

/** What is finished, drawn once: the splashes, and above them the strokes in the order in which they were done. */
const layers = { splashes: document.createElement("canvas"), ink: document.createElement("canvas") };
/** How much older splashes fade when a new one lands. */
const SPLASH_FADE = .12;
/** Splashes in flight, or caused by a stroke that is still being drawn, with the time of the hit. */
let fresh = [];
const SPLASH_MS = 300;

function resize() {
  const { width, height } = $("stage").getBoundingClientRect();
  for (const canvas of [$("paper"), $("board"), $("cursors"), layers.splashes, layers.ink]) {
    canvas.width = Math.round(width * devicePixelRatio);
    canvas.height = Math.round(height * devicePixelRatio);
  }
  const scale = Math.min(width / BOARD.w, height / BOARD.h);
  view = { scale, x: (width - BOARD.w * scale) / 2, y: (height - BOARD.h * scale) / 2 };
  $("card").style.transform = "translate(" + (view.x + (BOARD.w - 460) / 2 * scale) + "px,"
    + (view.y + (BOARD.h - 260) / 2 * scale) + "px) scale(" + scale + ")";
  drawPaper();
  settleAll();
}

function drawPaper() {
  const g = begin($("paper"));
  const left = -view.x / view.scale, top = -view.y / view.scale;
  g.fillStyle = "#2e383c";
  for (let y = Math.ceil(top / 32) * 32; y < BOARD.h - top; y += 32)
    for (let x = Math.ceil(left / 32) * 32; x < BOARD.w - left; x += 32) g.fillRect(x - 1, y - 1, 2, 2);
}

/** Draws everything finished anew, in the order in which it happened. */
function settleAll() {
  fresh = [];
  for (const canvas of Object.values(layers)) begin(canvas);
  const hits = Map.groupBy(splashes, (splash) => splash.stroke);
  for (const stroke of strokes.values()) {
    replaceOld(stroke);
    if (stroke.done) settle(stroke);
    for (const splash of hits.get(stroke.id) ?? []) settleSplash(splash);
  }
  invalidate(true, true);
}

/** A pen stroke that begins where its user began one before replaces that one, which goes at once. */
function replaceOld(stroke) {
  if (stroke.kind !== "pen" || stroke.points.length === 0) return;
  const [x, y] = stroke.points[0];
  let old;
  for (const other of strokes.values()) {
    if (other === stroke || other.id === stroke.id) break; // only those before it
    if (other.user === stroke.user && other.kind === "pen" && other.done
      && Math.hypot(other.points[0][0] - x, other.points[0][1] - y) < 3) old = other;
  }
  if (!old) return;
  const g = brush(layers.ink);
  g.globalCompositeOperation = "destination-out";
  drawStroke(g, old);
  g.globalCompositeOperation = "source-over";
}

/** Moves a finished stroke to its layer. */
function settle(stroke) {
  drawStroke(brush(layers.ink), stroke);
}

/** Moves a splash that has landed to its layer, where the older ones fade. */
function settleSplash(splash) {
  const canvas = layers.splashes, g = canvas.getContext("2d");
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalCompositeOperation = "destination-out";
  g.globalAlpha = SPLASH_FADE;
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.globalCompositeOperation = "source-over";
  g.globalAlpha = 1;
  drawSplash(brush(canvas), splash, 1);
}

/** Moves the splashes that have landed to the layer, once the stroke that caused them is there. */
function settleSplashes() {
  fresh = fresh.filter(({ splash, since }) => {
    if (performance.now() - since < SPLASH_MS || !strokes.get(splash.stroke).done) return true;
    settleSplash(splash);
    return false;
  });
  invalidate(true, true);
}

/** The canvas's context in board units. */
function brush(canvas) {
  const g = canvas.getContext("2d");
  const s = view.scale * devicePixelRatio;
  g.setTransform(s, 0, 0, s, view.x * devicePixelRatio, view.y * devicePixelRatio);
  g.lineCap = g.lineJoin = "round";
  return g;
}

function begin(canvas) {
  const g = canvas.getContext("2d");
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  return brush(canvas);
}

function drawBoard() {
  const g = begin($("board"));
  g.setTransform(1, 0, 0, 1, 0, 0);
  for (const canvas of Object.values(layers)) g.drawImage(canvas, 0, 0);
  brush($("board"));
  for (const stroke of strokes.values()) if (!stroke.done) drawStroke(g, stroke);
}

function drawStroke(g, { kind, points, color, label, done }) {
  if (points.length === 0) return;
  const [ax, ay] = points[0], [bx, by] = points[points.length - 1];
  g.strokeStyle = g.fillStyle = color;
  g.lineWidth = 5;
  g.beginPath();
  if (kind === "box") {
    g.rect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    g.fillStyle = "rgba(39, 46, 51, .6)";
    g.fill();
    g.stroke();
    g.font = "bold 34px " + FONT;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = "#d3c6aa";
    g.fillText(done ? label : label + "_", (ax + bx) / 2, (ay + by) / 2);
  } else if (kind === "arrow") {
    const angle = Math.atan2(by - ay, bx - ax), length = Math.hypot(bx - ax, by - ay), head = Math.min(20, length);
    g.moveTo(ax, ay);
    g.lineTo(bx - Math.cos(angle) * head * .7, by - Math.sin(angle) * head * .7);
    g.stroke();
    g.beginPath();
    g.moveTo(bx, by);
    for (const turn of [2.7, -2.7]) g.lineTo(bx + Math.cos(angle + turn) * head, by + Math.sin(angle + turn) * head);
    g.fill();
  } else {
    g.moveTo(ax, ay);
    for (let i = 1; i < points.length - 1; i++) {
      const [x, y] = points[i], [nx, ny] = points[i + 1];
      g.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
    }
    g.lineTo(bx, by);
    // A dark edge keeps the line apart from what it crosses.
    g.strokeStyle = "#1e2326";
    g.lineWidth = 14;
    g.stroke();
    g.strokeStyle = color;
    g.lineWidth = 7;
    g.stroke();
  }
}

/** Drops thrown along the blow; t runs from 0, the hit, to 1, when they have landed. */
function drawSplash(g, { at: [x, y], angle, seed }, t) {
  const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let v = Math.imul(seed ^ seed >>> 15, 1 | seed);
    v = v + Math.imul(v ^ v >>> 7, 61 | v) ^ v;
    return ((v ^ v >>> 14) >>> 0) / 2 ** 32;
  };
  const flown = 1 - (1 - t) ** 3;
  const drop = (dx, dy, r, stretch, turn) => {
    g.beginPath();
    g.ellipse(x + dx * flown, y + dy * flown, r * stretch, r, turn, 0, 2 * Math.PI);
    g.fill();
  };
  g.fillStyle = BLOOD;
  for (let i = 0; i < 5; i++) drop((random() - .5) * 12, (random() - .5) * 12, 3 + random() * 4, 1, 0);
  for (let i = 0; i < 14; i++) {
    // Most fly on with the blow, some bounce back.
    const way = angle + (random() - .5) * 1.7 + (random() < .25 ? Math.PI : 0);
    const far = 12 + 38 * random() ** 1.6;
    drop(Math.cos(way) * far, Math.sin(way) * far, 1.2 + 3 * random() ** 2, 1 + random() * 1.6, way);
  }
  for (let i = 0; i < 2; i++) {
    const dx = (random() - .5) * 16, length = 8 + random() * 16, width = 1.5 + random() * 2;
    g.fillRect(x + dx - width / 2, y, width, length * flown);
    drop(dx, length, width, 1, 0);
  }
  if (t < 1) {
    g.globalAlpha = 1 - t;
    g.strokeStyle = "#ffc2cc";
    g.lineWidth = 3;
    g.beginPath();
    g.arc(x, y, 6 + 20 * flown, 0, 2 * Math.PI);
    g.stroke();
    g.globalAlpha = 1;
  }
}

function drawCursors() {
  const g = begin($("cursors"));
  for (const { splash, since } of fresh) drawSplash(g, splash, Math.min((performance.now() - since) / SPLASH_MS, 1));
  for (const peer of peers.values()) {
    if (!peer.cursor) continue;
    const operator = peer.gate === "pending";
    const [x, y] = peer.cursor, name = operator ? "Operator" : peer.user;
    g.fillStyle = operator ? "#e69875" : peer.color;
    g.strokeStyle = "#1e2326";
    g.lineWidth = 2;
    g.beginPath();
    for (const [dx, dy] of [[0, 0], [0, 25], [7, 19], [18, 18]]) g.lineTo(x + dx, y + dy);
    g.closePath();
    g.stroke();
    g.fill();
    g.font = "bold 17px " + FONT;
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillRect(x + 16, y + 23, g.measureText(name).width + 14, 25);
    g.fillStyle = "#1e2326";
    g.fillText(name, x + 23, y + 36);
  }
}

function showStatus() {
  $("peers").textContent = peers.size + (peers.size === 1 ? " peer online" : " peers online");
  $("strokes").textContent = strokes.size + (strokes.size === 1 ? " stroke" : " strokes");
  $("clashes").textContent = splashes.length + (splashes.length === 1 ? " clash" : " clashes");
  $("tool").textContent = tool;
  $("tool").style.color = ink;
  $("note").textContent = { none: "", pending: "waiting for operator", verified: "verified" }[gate];
  $("note").className = gate;
  $("gate").hidden = gate !== "pending";
  const status = !connected ? "CONNECTING" : gate === "pending" ? "GATE" : "LIVE";
  window.__wbStatus = { user: me, status, gate, peers: peers.size, strokes: strokes.size };
  // The title tells scripts what is on screen, so it changes only after the frame that shows it.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (window.__wbStatus.status === status) document.title = "BLOOD ARENA | " + me + " | " + status;
  }));
}

// Changes made here, sent one request at a time so that they arrive in order. Whatever changes
// while a request is under way goes out together in the next one.
const outbox = new Map();
let sending = false;
async function flush() {
  if (sending) return;
  sending = true;
  while (outbox.size > 0) {
    const [path, take] = outbox.entries().next().value;
    outbox.delete(path);
    await fetch(path.split("#")[0], { method: "POST", body: JSON.stringify(take()) });
  }
  sending = false;
}
function post(key, take) { outbox.set(key, take); flush(); }

function sendCursor(at) {
  const own = peers.get(me);
  if (own) own.cursor = at;
  post("/cursor", () => ({ user: me, x: at[0], y: at[1] }));
  invalidate(false, true);
}

/** Strokes drawn in this window: how many of their points the server has. */
const own = new Map();
let active = null, labelling = null;
function sendStroke(stroke) {
  post("/stroke#" + stroke.id, () => {
    const sent = own.get(stroke.id);
    const from = stroke.kind === "pen" ? sent : Math.min(sent, 1);
    own.set(stroke.id, stroke.points.length);
    return { ...stroke, from, points: stroke.points.slice(from) };
  });
  invalidate(true, false);
}

function boardPoint(event) {
  const box = $("stage").getBoundingClientRect();
  const round = (v) => Math.round(v * 10) / 10;
  return [round((event.clientX - box.left - view.x) / view.scale), round((event.clientY - box.top - view.y) / view.scale)];
}

function finish(stroke) {
  stroke.done = true;
  settle(stroke);
  sendStroke(stroke);
}

function finishLabel() {
  if (!labelling) return;
  finish(labelling);
  labelling = null;
}

$("board").addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || active) return;
  finishLabel();
  $("board").setPointerCapture(event.pointerId);
  const at = boardPoint(event);
  active = { id: me + ":" + crypto.randomUUID(), user: me, color: ink, kind: tool, points: [at], label: "", done: false };
  own.set(active.id, 0);
  strokes.set(active.id, active);
  replaceOld(active);
  sendStroke(active);
  showStatus();
});
addEventListener("pointermove", (event) => {
  if (active) {
    const path = event.getCoalescedEvents().map(boardPoint);
    if (path.length === 0) path.push(boardPoint(event));
    if (active.kind === "pen") active.points.push(...path);
    else active.points = [active.points[0], path[path.length - 1]];
    sendStroke(active);
  }
  sendCursor(boardPoint(event));
});
addEventListener("pointerup", () => {
  if (!active) return;
  if (active.kind === "box") {
    labelling = active;
    sendStroke(active);
  } else finish(active);
  active = null;
});
addEventListener("keydown", (event) => {
  if (gate === "pending" || event.ctrlKey || event.altKey || event.metaKey) return;
  if (labelling) {
    if (event.key === "Enter" || event.key === "Escape") return finishLabel();
    if (event.key === "Backspace") labelling.label = labelling.label.slice(0, -1);
    else if (event.key.length === 1) labelling.label += event.key;
    sendStroke(labelling);
  } else if (TOOLS[event.key] && !active) {
    tool = TOOLS[event.key];
    showStatus();
  } else if (INKS[event.key] && !active) {
    ink = INKS[event.key];
    showStatus();
  }
});

$("card").addEventListener("submit", (event) => {
  event.preventDefault();
  if ($("gate-code").value.trim().toUpperCase() !== "OK") {
    $("gate-hint").textContent = "Type OK to approve.";
    return;
  }
  post("/gate-clear", () => ({ user: me }));
});

const events = new EventSource("/events?" + new URLSearchParams({ user: me, color, gate: query.get("gate") || "0" }));
function on(name, apply) {
  events.addEventListener(name, (event) => { apply(JSON.parse(event.data)); showStatus(); });
}
on("snapshot", (state) => {
  connected = true;
  strokes.clear();
  peers.clear();
  splashes.splice(0, Infinity, ...state.splashes);
  for (const stroke of state.strokes) strokes.set(stroke.id, stroke);
  for (const peer of state.peers) peers.set(peer.user, peer);
  gate = peers.get(me).gate;
  settleAll();
});
on("stroke", (delta) => {
  // This window already shows its own strokes, possibly newer than the echo.
  if (own.has(delta.id)) return;
  const isNew = !strokes.has(delta.id);
  applyStroke(strokes, delta);
  if (isNew) replaceOld(strokes.get(delta.id));
  if (delta.done) settle(strokes.get(delta.id));
  invalidate(true, false);
});
on("splash", (splash) => {
  splashes.push(splash);
  fresh.push({ splash, since: performance.now() });
  invalidate(false, true);
});
events.addEventListener("cursor", (event) => {
  const { user, x, y } = JSON.parse(event.data);
  if (user === me || !peers.has(user)) return;
  peers.get(user).cursor = [x, y];
  invalidate(false, true);
});
on("peer", (change) => {
  if (change.online) peers.set(change.peer.user, change.peer);
  else peers.delete(change.user);
  invalidate(false, true);
});
on("gate", (change) => {
  if (peers.has(change.user)) peers.get(change.user).gate = change.gate;
  if (change.user === me) {
    finishLabel();
    gate = change.gate;
  }
  invalidate(false, true);
});
events.onerror = () => { connected = false; showStatus(); };

$("name").textContent = me;
$("dot").style.background = color;
addEventListener("resize", resize);
resize();
showStatus();
</script>
</body>
</html>
`;

if (import.meta.main) {
  const [command, url] = process.argv.slice(2);
  if (command === "watch" && url) {
    await watchBoard(url);
  } else if (command === undefined) {
    const server = serveBoard(Number(process.env.PORT ?? 0));
    console.log(JSON.stringify({ url: `http://127.0.0.1:${server.port}`, port: server.port }));
  } else {
    console.error("usage: bun whiteboard_server.ts [watch URL]");
    process.exit(2);
  }
}

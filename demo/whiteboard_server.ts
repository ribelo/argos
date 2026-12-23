/**
 * Local multiplayer whiteboard: one loopback HTTP server, one self-contained page, no dependencies.
 *
 *   bun whiteboard_server.ts            serve on 127.0.0.1:$PORT (a free port by default)
 *   bun whiteboard_server.ts watch URL  show the live state of a running board in a terminal
 *
 * Everything on the board is in board units (BOARD), so every window shows the same picture at any size.
 */

export const BOARD = { w: 1280, h: 720 };

/** Board positions of the gate's controls, for scripts that operate it with a real pointer. */
export const GATE = { code: { x: 640, y: 374 }, confirm: { x: 640, y: 438 } };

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

export interface Peer {
  user: string;
  color: string;
  gate: GateState;
  cursor: Point | null;
}

export interface Snapshot {
  strokes: Stroke[];
  peers: Peer[];
}

export type BoardEvent =
  | { event: "snapshot"; data: Snapshot }
  | { event: "stroke"; data: StrokeDelta }
  | { event: "cursor"; data: { user: string; x: number; y: number } }
  | { event: "peer"; data: { online: true; peer: Peer } | { online: false; user: string } }
  | { event: "gate"; data: { user: string; verified: true } };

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

  apply(message: BoardEvent): void {
    switch (message.event) {
      case "snapshot":
        this.strokes.clear();
        this.peers.clear();
        for (const stroke of message.data.strokes) this.strokes.set(stroke.id, stroke);
        for (const peer of message.data.peers) this.peers.set(peer.user, peer);
        break;
      case "stroke":
        applyStroke(this.strokes, message.data);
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
        if (peer) peer.gate = "verified";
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

export function serveBoard(port: number) {
  const strokes = new Map<string, Stroke>();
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
      case "/gate-clear": {
        const { user } = body;
        check(isName(user), "user must be a short string");
        verified.add(user);
        const peer = peers.get(user);
        if (peer) peer.gate = "verified";
        broadcast({ event: "gate", data: { user, verified: true } });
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
      paint("#859289", " whiteboard /events"),
      "",
      ` peers ${paint("#a7c080", String(board.peers.size))}   strokes ${paint("#a7c080", String(strokes.length))}`,
      ` points ${points}   events ${events}`,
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
<title>Whiteboard</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: #1e2326; color: #d3c6aa;
    font: 18px/1 "JetBrains Mono", "DejaVu Sans Mono", ui-monospace, monospace; }
  #bar { height: 44px; padding: 0 18px; display: flex; align-items: center; gap: 28px;
    background: #272e33; border-bottom: 1px solid #374145; white-space: nowrap; }
  #me { display: flex; align-items: center; gap: 10px; font-weight: bold; }
  #dot { width: 14px; height: 14px; border-radius: 50%; }
  #note { color: #a7c080; }
  #note.pending { color: #e69875; }
  #tool { margin-left: auto; color: #859289; }
  #stage { position: absolute; inset: 44px 0 0 0; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #board { cursor: none; touch-action: none; }
  #cursors { pointer-events: none; }
  #gate { position: absolute; inset: 0; background: rgba(20, 24, 26, .78); }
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
  <span id="me"><span id="dot"></span><span id="name"></span></span>
  <span id="peers"></span><span id="strokes"></span><span id="note"></span>
  <span id="tool"></span>
</div>
<div id="stage">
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

const strokes = new Map();
const peers = new Map();
let gate = query.get("gate") === "1" ? "pending" : "none";
let connected = false;
let tool = "pen";
let view = { scale: 1, x: 0, y: 0 };
let boardStale = true, cursorsStale = true, frameAsked = false;

function invalidate(board, cursors) {
  boardStale ||= board;
  cursorsStale ||= cursors;
  if (!frameAsked) { frameAsked = true; requestAnimationFrame(frame); }
}

function frame() {
  frameAsked = false;
  if (boardStale) drawBoard();
  if (cursorsStale) drawCursors();
  boardStale = cursorsStale = false;
}

function resize() {
  const { width, height } = $("stage").getBoundingClientRect();
  for (const id of ["board", "cursors"]) {
    $(id).width = Math.round(width * devicePixelRatio);
    $(id).height = Math.round(height * devicePixelRatio);
  }
  const scale = Math.min(width / BOARD.w, height / BOARD.h);
  view = { scale, x: (width - BOARD.w * scale) / 2, y: (height - BOARD.h * scale) / 2 };
  $("card").style.transform = "translate(" + (view.x + (BOARD.w - 460) / 2 * scale) + "px,"
    + (view.y + (BOARD.h - 260) / 2 * scale) + "px) scale(" + scale + ")";
  invalidate(true, true);
}

function begin(canvas) {
  const g = canvas.getContext("2d");
  const s = view.scale * devicePixelRatio;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.setTransform(s, 0, 0, s, view.x * devicePixelRatio, view.y * devicePixelRatio);
  g.lineCap = g.lineJoin = "round";
  return g;
}

function drawBoard() {
  const g = begin($("board"));
  const left = -view.x / view.scale, top = -view.y / view.scale;
  g.fillStyle = "#2e383c";
  for (let y = Math.ceil(top / 32) * 32; y < BOARD.h - top; y += 32)
    for (let x = Math.ceil(left / 32) * 32; x < BOARD.w - left; x += 32) g.fillRect(x - 1, y - 1, 2, 2);
  for (const stroke of strokes.values()) drawStroke(g, stroke);
}

function drawStroke(g, { kind, points, color, label, done }) {
  if (points.length === 0) return;
  const [ax, ay] = points[0], [bx, by] = points[points.length - 1];
  g.strokeStyle = g.fillStyle = color;
  g.lineWidth = 4;
  g.beginPath();
  if (kind === "box") {
    g.rect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    g.fillStyle = "#272e33";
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
    g.stroke();
  }
}

function drawCursors() {
  const g = begin($("cursors"));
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
  $("tool").textContent = tool;
  $("note").textContent = { none: "", pending: "waiting for operator", verified: "verified" }[gate];
  $("note").className = gate;
  $("gate").hidden = gate !== "pending";
  const status = !connected ? "CONNECTING" : gate === "pending" ? "GATE" : "LIVE";
  window.__wbStatus = { user: me, status, gate, peers: peers.size, strokes: strokes.size };
  // The title tells scripts what is on screen, so it changes only after the frame that shows it.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (window.__wbStatus.status === status) document.title = "Whiteboard | " + me + " | " + status;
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

function finishLabel() {
  if (!labelling) return;
  labelling.done = true;
  sendStroke(labelling);
  labelling = null;
}

$("board").addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || active) return;
  finishLabel();
  $("board").setPointerCapture(event.pointerId);
  const at = boardPoint(event);
  active = { id: me + ":" + crypto.randomUUID(), user: me, color, kind: tool, points: [at], label: "", done: false };
  own.set(active.id, 0);
  strokes.set(active.id, active);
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
  if (active.kind === "box") labelling = active;
  else active.done = true;
  sendStroke(active);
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
  for (const stroke of state.strokes) strokes.set(stroke.id, stroke);
  for (const peer of state.peers) peers.set(peer.user, peer);
  gate = peers.get(me).gate;
  invalidate(true, true);
});
on("stroke", (delta) => {
  // This window already shows its own strokes, possibly newer than the echo.
  if (own.has(delta.id)) return;
  applyStroke(strokes, delta);
  invalidate(true, false);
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
on("gate", ({ user }) => {
  if (peers.has(user)) peers.get(user).gate = "verified";
  if (user === me) gate = "verified";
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

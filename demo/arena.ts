/**
 * The choreography of BLOOD ARENA, shared by the scripts that film it: who draws which stroke, and when.
 *
 * Every agent writes the logo of Blood, a drop and the word, in its own color and in its own places on the board.
 * Every path is in board units. The logo follows docs/assets/blood.svg of the Blood repository, whose shapes it
 * fills with single pen strokes.
 */
import { BOARD, type Point, type StrokeKind } from "./whiteboard_server.ts";

export const GATED = "Agent-3";

/** Every agent's ink. Agent-1 has the crimson of Blood. */
export const COLORS = ["#dc1f3a", "#dbbc7f", "#d699b6", "#56c5d0", "#a7c080", "#e0a458", "#7f9fe3", "#b48ef0"];

export interface Job {
  /** Number of the agent that does it, from 1. */
  agent: number;
  /** Earliest start on the choreography's clock. */
  at: number;
  ms: number;
  kind: StrokeKind;
  path: Point[];
  /** Lowercase letters only, because argos presses them as keys. */
  label?: string;
  /** Drawn in Blood's crimson instead of the agent's own color. */
  blood?: boolean;
  /** Dropped when the agent comes too late for it. No part of a logo is, because a letter would be missing. */
  duel?: boolean;
}

/** How late a duel's stroke may begin before it is dropped. */
export const DUEL_PATIENCE_MS = 700;

const mix = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** The same path with a point at every `gap` units, so that a pen that follows it keeps an even speed. */
export function resample(path: Point[], gap = 11): Point[] {
  const lengths = path.slice(1).map(([x, y], i) => Math.hypot(x - path[i][0], y - path[i][1]));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const steps = Math.max(Math.ceil(total / gap), 1);
  const even: Point[] = [path[0]];
  let i = 0;
  let passed = 0;
  for (let step = 1; step < steps; step++) {
    const at = (total * step) / steps;
    while (passed + lengths[i] < at) passed += lengths[i++];
    even.push(mix(path[i], path[i + 1], (at - passed) / lengths[i]));
  }
  return [...even, path.at(-1)!];
}

// --- the logo ------------------------------------------------------------------------------------

/** Half the pen's width, by which paths stay inside the shape they fill. */
const PEN = 3.5;
/** The most that two turns of a pen may lie apart, a little less than its width, so that no gap stays open. */
const TURN = 5.5;
/** The size of the logo in the svg. */
const LOGO = { w: 1282.9, h: 347.2 };

/** The strokes of a logo: the drop, B, L, O, O and D. Each fills its whole shape. */
type Logo = Point[][];

/** One line that winds from `outer` to `inner`, rings of equally many points, in as many turns as fill the space. */
function spiral(outer: Point[], inner: Point[]): Point[] {
  const n = outer.length;
  const depth = Math.max(...outer.map(([x, y], i) => Math.hypot(x - inner[i][0], y - inner[i][1])));
  const between = Math.max(Math.ceil(depth / TURN), 1);
  // The first and the last turn are whole, and those between them wind inwards.
  return Array.from({ length: (between + 2) * n }, (_, i) =>
    mix(outer[i % n], inner[i % n], Math.min(Math.max((i / n - 1) / between, 0), 1)));
}

/** The logo with its top left corner at (`originX`, `originY`), 1282.9 by 347.2 units large at `scale` 1. */
export function drawLogoAt(originX: number, originY: number, scale: number): Logo {
  const place = ([x, y]: Point): Point => [originX + x * scale, originY + y * scale];
  // Close enough for the corners of a small logo.
  const even = (path: Point[]) => resample(path, Math.max(16 * scale, 3));

  /** A clockwise ring around the svg's rectangle, from the top of its left side to the bottom of it. */
  const ring = (a: Point, b: Point, left: number, right: number, grow: number): Point[] => {
    const [ax, ay] = place(a).map((v) => v - grow);
    const [bx, by] = place(b).map((v) => v + grow);
    const l = Math.max(left * scale + grow, 0.5);
    const r = Math.max(right * scale + grow, 0.5);
    const corners = [[ax + l, ay + l, l, 180], [bx - r, ay + r, r, 270], [bx - r, by - r, r, 0], [ax + l, by - l, l, 90]];
    const arcs = corners.map(([cx, cy, radius, from]) => Array.from({ length: 9 }, (_, i): Point => {
      const angle = ((from + i * 11.25) * Math.PI) / 180;
      return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
    }));
    return arcs.flatMap((arc, i) => i === 3 ? arc : [...arc, ...[0.2, 0.4, 0.6, 0.8].map((t) => mix(arc[8], arcs[i + 1][0], t))]);
  };
  const bowl = (a: Point, b: Point, right: number, counterA: Point, counterB: Point): Point[] =>
    spiral(ring(a, b, 0, right, -PEN), ring(counterA, counterB, 0, 14, PEN));

  const letterB = () => {
    const upper = bowl([312.9, 0], [489, 160], 62, [384.6, 53.7], [415.7, 130.8]);
    const lower = bowl([312.9, 152], [493.1, 347.2], 62, [384.6, 185], [420.5, 286]);
    // The upper bowl is drawn from the inside out. It ends on the left side, where the lower one begins.
    return even([...upper.reverse(), upper.at(-1)!, ...lower]);
  };
  const letterL = () => {
    // An odd number, because the last pass must run like the first.
    const passes = 2 * Math.ceil((73.4 * scale - 2 * PEN) / TURN / 2) + 1;
    const right = place([666.1, 0])[0] - PEN;
    const top = originY + PEN;
    const passed = Array.from({ length: passes }, (_, i) => {
      const [x, y] = mix(place([517.2, 347.2]), place([590.6, 288]), i / (passes - 1));
      const inset = PEN * (1 - (2 * i) / (passes - 1));
      const pass: Point[] = [[x + inset, top], [x + inset, y - inset], [right, y - inset]];
      return i % 2 === 0 ? pass : pass.reverse();
    }).flat();
    // It begins along the top and ends down the right side, which makes both straight.
    return even([[passed.at(-3)![0], top], ...passed, [right, passed[2][1]]]);
  };
  const letterO = (shift: number) => even(spiral(
    ring([684 + shift, -3.2], [865 + shift, 350.3], 86, 86, -PEN),
    ring([757.2 + shift, 60.8], [791.8 + shift, 286.4], 15, 15, PEN)));
  const letterD = () => even(bowl([1102.3, 0], [1282.9, 347.2], 78, [1176.1, 60.8], [1209.1, 285.8]));

  /** The svg's drop: a small circle on top, a large one below, and the two lines that touch both. */
  const drop = () => {
    const [center, radius]: [Point, number] = [[512, 590], 158];
    const arc = ([cx, cy]: Point, r: number, from: number, to: number, count: number) =>
      Array.from({ length: count }, (_, i): Point => {
        const angle = ((from + ((to - from) * i) / (count - 1)) * Math.PI) / 180;
        return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
      });
    const tip = arc([512, 317.5], 20, -149.6, -30.4, 7);
    const belly = arc(center, radius, -30.4, 210.4, 40);
    const side = (a: Point, b: Point) => [0.15, 0.3, 0.45, 0.6, 0.75, 0.9].map((t) => mix(a, b, t));
    const contour = [...tip, ...side(tip.at(-1)!, belly[0]), ...belly, ...side(belly.at(-1)!, tip[0])];
    const sized = (factor: number) => contour.map((p) => {
      const [x, y] = mix(center, p, factor);
      return place([-272.8 + x * 0.7706, -229.24 + y * 0.7706]);
    });
    return even(spiral(sized(1 - PEN / (radius * 0.7706 * scale)), sized(0.08)));
  };
  return [drop(), letterB(), letterL(), letterO(0), letterO(207.7), letterD()];
}

// --- who writes where ----------------------------------------------------------------------------

/** The board is a wall of three columns and five rows, with one logo in each place. */
const SCALE = 0.305;
const COLUMN = 417;
const ROW = 141;
/** How far the middle logo of each row stands off its column's middle. At 27 it touches its neighbor. */
const SHIFT = [27, 0, 0, 27, -27];
const middleOf = ([row, column]: [row: number, column: number]): Point =>
  [BOARD.w / 2 + (column - 1) * COLUMN + (column === 1 ? SHIFT[row] : 0), BOARD.h / 2 + (row - 2) * ROW];
const logoIn = (middle: Point): Logo => drawLogoAt(middle[0] - (LOGO.w * SCALE) / 2, middle[1] - (LOGO.h * SCALE) / 2, SCALE);

/** The middle of the board is Agent-3's alone, for the logo that its handoff interrupts. */
const CENTER = logoIn(middleOf([2, 1]));
/** The places of agents 1 to 8, the home first. Nobody ever writes in another's. */
const HOMES = ([
  [[1, 1]], [[1, 0], [3, 2]], [[3, 1]], [[1, 2], [3, 0]], [[2, 0], [0, 2]], [[2, 2], [4, 0]], [[0, 0], [4, 1]], [[4, 2], [0, 1]],
] as [number, number][][]).map((places) => places.map((place) => ({ middle: middleOf(place), logo: logoIn(middleOf(place)) })));

/** Where on the board the agent writes its first logo, for cameras. */
export const homeOf = (agent: number): Point => HOMES[(agent - 1) % HOMES.length][0].middle;

/** The least time between two strokes, in which the pen travels. */
const LIFT_MS = 250;

/** Writes the strokes one after another within `ms`, each for a time that fits its length. */
function write(agent: number, at: number, ms: number, strokes: Point[][], blood?: boolean): Job[] {
  const points = strokes.reduce((sum, path) => sum + path.length, 0);
  const drawing = ms - LIFT_MS * strokes.length;
  let start = at;
  return strokes.map((path) => {
    const job: Job = { agent, at: Math.round(start), ms: Math.round((drawing * path.length) / points), kind: "pen", path, blood };
    start += job.ms + LIFT_MS;
    return job;
  });
}

/** Writes logo after logo from `from` to `until`, in the agent's places by turns, beginning with number `first`. */
function keepWriting(agent: number, from: number, until: number, pace: (at: number) => number, first: number, blood?: boolean): Job[] {
  const places = HOMES[agent - 1];
  const count = Math.max(Math.round((until - from) / pace(from)), 1);
  const ms = (until - from) / count;
  return Array.from({ length: count }, (_, i) => write(agent, from + i * ms, ms, places[(first + i) % places.length].logo, blood)).flat();
}

/** One agent writes its logo alone, neatly from left to right. At `pace` 1 it takes ten seconds. */
export const signature = (agent: number, at: number, pace: number): Job[] => write(agent, at, 10_000 * pace, HOMES[agent - 1][0].logo);

/** Agents `a` and `b` write from `from` to `until`, `b` a little behind. Logos begun after `calmUntil` go faster. */
export function duel(a: number, b: number, from: number, until: number, calmUntil: number): Job[] {
  const pace = (at: number) => at < calmUntil ? 5_000 : 4_200;
  return [...keepWriting(a, from, until, pace, 0), ...keepWriting(b, from + 500, until, pace, 0)];
}

/** The gated agent begins a logo in the middle of the board, and gets as far as the drop. */
export const raid = (agent: number, at: number, ms: number): Job => ({ agent, at, ms, kind: "pen", path: CENTER[0] });

/** After its handoff the agent writes the word beside that drop. */
export const amends = (agent: number, at: number, ms: number): Job[] => write(agent, at, ms, CENTER.slice(1));

/** Everybody writes at full speed, first away from home; in crimson when `blood` says so. */
export const storm = (agents: number[], from: number, until: number, blood: boolean): Job[] =>
  agents.flatMap((agent, i) => keepWriting(agent, from + i * 60, until, () => 4_200, 1, blood));

/** Everybody writes the logo at home once more, all at the same time. */
export const victory = (agents: number[], at: number, ms: number): Job[] =>
  agents.flatMap((agent) => write(agent, at, ms, HOMES[agent - 1][0].logo));

// --- the camera ----------------------------------------------------------------------------------

/**
 * The middle of a view of `view` units on the canvas that looks at `target` in `window`, without looking past the
 * window's edges where it does not have to.
 */
export function lookAt(target: Point, window: { x: number; y: number; w: number; h: number }, view: { w: number; h: number }) {
  const along = (at: number, start: number, size: number, seen: number) =>
    seen >= size ? start + size / 2 : Math.min(Math.max(at, start + seen / 2), start + size - seen / 2);
  return { center_x: along(target[0], window.x, window.w, view.w), center_y: along(target[1], window.y, window.h, view.h) };
}

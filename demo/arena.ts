/**
 * The choreography of BLOOD ARENA, shared by the scripts that film it: who draws which stroke, and when.
 *
 * Every path is in board units. The logo follows docs/assets/blood.svg of the Blood repository, whose shapes
 * it fills with single pen strokes. The duels are random but seeded, so every run draws the same ones.
 */
import { BOARD, type Point, type StrokeKind } from "./whiteboard_server.ts";

export const GATED = "Agent-3";

/** Agent-1 fights for Blood, everybody else for a color of their own. */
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
  /** Part of a fight: dropped when the agent comes too late for it. */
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

const LOGO_SCALE = 0.72;
const LOGO_AT: Point = [178, 235];
/** Half the pen's width, by which paths stay inside the shape they fill. */
const PEN = 3.5;
const place = ([x, y]: Point): Point => [LOGO_AT[0] + x * LOGO_SCALE, LOGO_AT[1] + y * LOGO_SCALE];

/** A clockwise ring in board units around the svg's rectangle, from the top of its left side to the bottom of it. */
function ring([x0, y0]: Point, [x1, y1]: Point, left: number, right: number, grow: number): Point[] {
  const [ax, ay] = place([x0, y0]).map((v) => v - grow);
  const [bx, by] = place([x1, y1]).map((v) => v + grow);
  const l = Math.max(left * LOGO_SCALE + grow, 0.5);
  const r = Math.max(right * LOGO_SCALE + grow, 0.5);
  const corners = [[ax + l, ay + l, l, 180], [bx - r, ay + r, r, 270], [bx - r, by - r, r, 0], [ax + l, by - l, l, 90]];
  const arcs = corners.map(([cx, cy, radius, from]) => Array.from({ length: 9 }, (_, i): Point => {
    const angle = ((from + i * 11.25) * Math.PI) / 180;
    return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
  }));
  return arcs.flatMap((arc, i) => i === 3 ? arc : [...arc, ...[0.2, 0.4, 0.6, 0.8].map((t) => mix(arc[8], arcs[i + 1][0], t))]);
}

/** One line that winds from `outer` to `inner`, rings of equally many points. Both are drawn as whole turns. */
function spiral(outer: Point[], inner: Point[], turns: number): Point[] {
  const n = outer.length;
  return Array.from({ length: turns * n }, (_, i) =>
    mix(outer[i % n], inner[i % n], Math.min(Math.max((i / n - 1) / (turns - 2), 0), 1)));
}

const bowl = (a: Point, b: Point, left: number, right: number, counterA: Point, counterB: Point): Point[] =>
  spiral(ring(a, b, left, right, -PEN), ring(counterA, counterB, 0, 14, PEN), 8);

function letterB(): Point[] {
  const upper = bowl([312.9, 0], [489, 160], 0, 62, [384.6, 53.7], [415.7, 130.8]);
  const lower = bowl([312.9, 152], [493.1, 347.2], 0, 62, [384.6, 185], [420.5, 286]);
  // The upper bowl is drawn from the inside out. It ends on the left side, where the lower one begins.
  return resample([...upper.reverse(), upper.at(-1)!, ...lower]);
}

function letterL(): Point[] {
  const passes = 7;
  const right = place([666.1, 0])[0] - PEN;
  const top = LOGO_AT[1] + PEN;
  const passed = Array.from({ length: passes }, (_, i) => {
    const [x, y] = mix(place([517.2, 347.2]), place([590.6, 288]), i / (passes - 1));
    const inset = PEN * (1 - (2 * i) / (passes - 1));
    const pass: Point[] = [[x + inset, top], [x + inset, y - inset], [right, y - inset]];
    return i % 2 === 0 ? pass : pass.reverse();
  }).flat();
  // It begins along the top and ends down the right side, which makes both straight.
  return resample([[passed.at(-3)![0], top], ...passed, [right, passed[2][1]]]);
}

function letterO(shift: number): Point[] {
  const outer = ring([684 + shift, -3.2], [865 + shift, 350.3], 86, 86, -PEN);
  return resample(spiral(outer, ring([757.2 + shift, 60.8], [791.8 + shift, 286.4], 15, 15, PEN), 8));
}

const letterD = () => resample(bowl([1102.3, 0], [1282.9, 347.2], 0, 78, [1176.1, 60.8], [1209.1, 285.8]));

const DROP: Point = [512, 590];
const DROP_RADIUS = 158;
/** The svg's drop: a small circle on top, a large one below, and the two lines that touch both. */
function dropContour(): Point[] {
  const arc = ([cx, cy]: Point, radius: number, from: number, to: number, count: number) =>
    Array.from({ length: count }, (_, i): Point => {
      const angle = ((from + ((to - from) * i) / (count - 1)) * Math.PI) / 180;
      return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
    });
  const tip = arc([512, 317.5], 20, -149.6, -30.4, 7);
  const belly = arc(DROP, DROP_RADIUS, -30.4, 210.4, 40);
  const side = (a: Point, b: Point) => [0.15, 0.3, 0.45, 0.6, 0.75, 0.9].map((t) => mix(a, b, t));
  return [...tip, ...side(tip.at(-1)!, belly[0]), ...belly, ...side(belly.at(-1)!, tip[0])];
}
const dropPoint = ([x, y]: Point): Point => place([-272.8 + x * 0.7706, -229.24 + y * 0.7706]);
const scaledDrop = (factor: number) => dropContour().map((p) => dropPoint(mix(DROP, p, factor)));

/** The drop with a thick wall, which leaves room for its highlight. */
const drop = () => resample(spiral(scaledDrop(1 - PEN / (DROP_RADIUS * 0.7706 * LOGO_SCALE)), scaledDrop(0.5), 9));
/** A gleam on the drop's left side: a crescent of three passes. */
const gleam = () => resample([0.3, 0.24, 0.18].flatMap((factor, pass) => {
  const crescent = Array.from({ length: 15 }, (_, i): Point => {
    const angle = ((130 + i * 6.5) * Math.PI) / 180;
    return dropPoint([DROP[0] + DROP_RADIUS * factor * Math.cos(angle), DROP[1] + DROP_RADIUS * factor * Math.sin(angle)]);
  });
  return pass % 2 === 0 ? crescent : crescent.reverse();
}), 6);

const LOGO = { drop: drop(), gleam: gleam(), letters: [letterB(), letterL(), letterO(0), letterO(207.7), letterD()] };

/** One agent draws the logo alone, neatly from left to right. At `pace` 1 it takes ten seconds. */
export function signature(agent: number, at: number, pace: number): Job[] {
  const parts: [start: number, ms: number, path: Point[]][] = [
    [0, 1_900, LOGO.drop], [2_200, 400, LOGO.gleam], [2_900, 1_500, LOGO.letters[0]], [4_700, 800, LOGO.letters[1]],
    [5_800, 1_200, LOGO.letters[2]], [7_300, 1_200, LOGO.letters[3]], [8_800, 1_200, LOGO.letters[4]],
  ];
  return parts.map(([start, ms, path]) => ({ agent, at: at + start * pace, ms: ms * pace, kind: "pen", path, blood: true }));
}

/** What the rogue does once it changed sides: it draws the drop that it went for. */
export const amends = (agent: number, at: number, ms: number): Job[] => [
  { agent, at, ms, kind: "pen", path: LOGO.drop, blood: true },
  { agent, at, ms: 350, kind: "pen", path: LOGO.gleam, blood: true },
];

/** Five agents draw the letters over the battlefield at the same time, and a sixth one underlines them. */
export function victory([underliner, ...writers]: number[], at: number, ms: number): Job[] {
  const underline = resample(Array.from({ length: 81 }, (_, i): Point => {
    const t = i / 40;
    const back = t > 1;
    return [180 + 920 * (back ? 2 - t : t), (back ? 519 : 512) + 5 * Math.sin(t * 9)];
  }));
  return [
    { agent: underliner, at: at + 200, ms: ms * 0.6, kind: "pen", path: underline, blood: true },
    ...LOGO.letters.map((path, i): Job => ({ agent: writers[i % writers.length], at: at + i * 120, ms, kind: "pen", path, blood: true })),
  ];
}

// --- the fights ----------------------------------------------------------------------------------

function randomFrom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const onBoard = ([x, y]: Point): Point => [Math.min(Math.max(x, 16), BOARD.w - 16), Math.min(Math.max(y, 16), BOARD.h - 16)];

/** A slightly bent cut between two points. */
function cut(from: Point, to: Point, bend: number): Point[] {
  const [a, b] = [onBoard(from), onBoard(to)];
  const middle = mix(a, b, 0.5);
  const control: Point = [middle[0] - (b[1] - a[1]) * bend, middle[1] + (b[0] - a[0]) * bend];
  return resample(Array.from({ length: 21 }, (_, i) => onBoard(mix(mix(a, control, i / 20), mix(control, b, i / 20), i / 20))), 14);
}

/** The rogue's way to the drop. It ends just before it. */
export const raid = (agent: number, at: number, ms: number): Job =>
  ({ agent, at, ms, kind: "pen", path: cut([900, 170], [392, 372], 0.08) });

const TAUNTS = ["mine", "nope", "ha", "oops", "no", "out"];

/** Four rows of battlefields above and below the logo; `n` picks one. */
const field = (n: number): Point => [190 + (n % 4) * 300, n % 8 < 4 ? 118 : 612];

/**
 * Agents `a` and `b` go for each other from `from` to `until`, in rounds that wander over the board. Each cut
 * crosses the one before. Until `logoUntil` every third round is fought on top of the logo.
 */
export function duel(a: number, b: number, from: number, until: number, logoUntil: number): Job[] {
  const random = randomFrom(a * 101 + b);
  const spread = (v: number) => (random() - 0.5) * 2 * v;
  const jobs: Job[] = [];
  const ROUND_MS = 2_500;
  for (let round = 0, t = from; t + 2_000 <= until; round++, t += ROUND_MS) {
    const onLogo = round % 3 === 0 && t < logoUntil;
    const [cx, cy]: Point = onLogo ? [250 + ((a * 170 + round * 130) % 780), 360] : field(a * 3 + round * 5);
    const c: Point = [cx + spread(40), cy + spread(18)];
    const w = 120 + random() * 60;
    const h = onLogo ? 135 : 72;
    const slash = (agent: number, at: number, side: 1 | -1, dx = 0): Job => {
      const p: Point = [c[0] - w + dx + spread(20), c[1] - side * h];
      const q: Point = [c[0] + w + dx + spread(20), c[1] + side * h];
      return { agent, at: t + at, ms: 340, kind: "pen", path: random() < 0.5 ? cut(p, q, spread(0.12)) : cut(q, p, spread(0.12)), duel: true };
    };
    const [first, second] = round % 2 === 0 ? [b, a] : [a, b];
    jobs.push(slash(first, 0, 1), slash(second, 330, -1));
    if (round % 3 === 1) {
      // One fences the other in, who scratches the fence out.
      const zigzag = Array.from({ length: 9 }, (_, i) => onBoard([c[0] - 110 + i * 27, c[1] + (i % 2 ? 52 : -52)]));
      jobs.push(
        { agent: first, at: t + 850, ms: 380, kind: "box", path: [onBoard([c[0] - 95, c[1] - 48]), onBoard([c[0] + 95, c[1] + 48])],
          label: TAUNTS[Math.floor(random() * TAUNTS.length)], duel: true },
        { agent: second, at: t + 1_500, ms: 520, kind: "pen", path: resample(zigzag, 14), duel: true },
      );
    } else if (round % 3 === 2) {
      const stab = (agent: number, at: number, side: number): Job => ({ agent, at: t + at, ms: 300, kind: "arrow",
        path: [onBoard([c[0] + side * 170, c[1] + spread(60)]), onBoard([c[0] - side * 30, c[1] + spread(20)])], duel: true });
      jobs.push(stab(first, 850, 1), stab(second, 1_150, -1), slash(first, 1_600, -1, 50));
    } else {
      jobs.push(slash(first, 850, -1, 45), slash(second, 1_180, 1, -45), slash(first, 1_700, 1, 80));
    }
  }
  return jobs;
}

/** Everybody cuts at once, all over the board but not over the logo; in crimson when `blood` says so. */
export function storm(agents: number[], from: number, until: number, blood: boolean): Job[] {
  const random = randomFrom(from);
  const jobs: Job[] = [];
  for (let round = 0, t = from; t + 700 <= until; round++, t += 850) {
    agents.forEach((agent, i) => {
      const [x, y] = field(i + round * 3 + (i % 2) * 4);
      const side = random() < 0.5 ? 1 : -1;
      const w = 90 + random() * 70;
      const dx = (random() - 0.5) * 120;
      jobs.push({ agent, at: t + i * 60, ms: 330, kind: "pen", blood, duel: true,
        path: cut([x + dx - w, y - side * 70], [x + dx + w, y + side * 70], (random() - 0.5) * 0.3) });
    });
  }
  return jobs;
}

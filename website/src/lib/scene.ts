/**
 * What the site's figures are drawn from: the tones, the emblem over each
 * isometric station, the sign in each round station mark, and the paths of a
 * change on its lane. The components in components/scene/ draw them.
 */

/** Mint is the route and a pass, amber a repair or a person's turn, blue a
    review or a machine, red a stop. Each is a palette token. */
export type Tone = "accent" | "amber" | "blue" | "red";

/** A part's place on its map, in per cent: on a wide page, then on a phone.
    styles/board.css puts a part of class `at` there. */
export type Spot = readonly [x: number, y: number, mx: number, my: number];
export const placed = ([x, y, mx, my]: Spot): string =>
  `--x:${x}%;--y:${y}%;--mx:${mx}%;--my:${my}%`;

/** An isometric station: its name, where it stands in the scene's view box,
    its emblem and its tone. `lower` moves the emblem down, for a station
    whose emblem would touch the label of the one behind it. */
export interface IsoStation {
  id: string;
  name: string;
  x: number;
  y: number;
  emblem: keyof typeof EMBLEMS;
  tone: Tone;
  lower?: boolean;
}

/** A glowing route between stations, as one SVG path. */
export interface IsoRoute {
  d: string;
  tone: Tone;
}

/** The emblems that float over an isometric station, centred on 0 0. */
export const EMBLEMS = {
  document:
    "M-11 -18H11Q16 -18 16 -13V13Q16 18 11 18H-11Q-16 18 -16 13V-13Q-16 -18 -11 -18ZM-8 -8H8M-8 0H8M-8 8H2",
  code: "m-11 -10 -11 10 11 10m22-20 11 10 -11 10m-7-26 -8 32",
  flask:
    "M-7 -18H7M-4 -18V-6L-16 13Q-18 18 -13 18H13Q18 18 16 13L4 -6V-18M-9 3H9M-5 10a1 1 0 1 0 2 0a1 1 0 1 0 -2 0",
  wrench:
    "M5 -17A11 11 0 0 0 -5 -3L-18 10Q-21 14 -17 17Q-14 20 -10 17L3 4A11 11 0 0 0 17 -8L10 -1 3 -3 0 -10 7 -17Z",
  magnifier:
    "M11 -4A15 15 0 1 1 -19 -4A15 15 0 1 1 11 -4M7 7 19 19M-11 -4 -6 1 3 -8",
  person:
    "M8 -10A8 8 0 1 1 -8 -10A8 8 0 1 1 8 -10M-17 17V13Q-17 4 0 4T17 13V17Z",
} as const;

/** The signs of the round station marks, on a 24 by 24 grid. */
export const SIGNS = {
  "pick-up":
    "M4 13H8L10 16H14L16 13H20M12 2V11M8 7L12 11L16 7M7 6H5L2 13V20H22V13L19 6H17",
  build: "M7 6L2 12L7 18M17 6L22 12L17 18M14 4L10 20",
  open: "M6 9v6M9 6A3 3 0 1 1 3 6A3 3 0 0 1 9 6M9 18A3 3 0 1 1 3 18A3 3 0 0 1 9 18M21 18A3 3 0 1 1 15 18A3 3 0 0 1 21 18M18 15V10Q18 6 14 6H12M15 3L12 6L15 9",
  drive: "M20 6v5h-5M4 18v-5h5M4 9a8.3 8.3 0 0 1 16 2M20 15a8.3 8.3 0 0 1-16-2",
  repair:
    "M20 9L15 14L10 9L15 4A7 7 0 0 0 6 13L2 17L6 21L11 16A7 7 0 0 0 20 9Z",
  merge: "M16 8A4 4 0 1 1 8 8A4 4 0 1 1 16 8M4 21C4 12 20 12 20 21",
  "follow-up": "M4 12L9 17L19 7M16 16H22M19 13V19",
  read: "M17 10.500A6.500 6.500 0 1 1 4 10.500A6.500 6.500 0 0 1 17 10.500M15.200 15.200L20.500 20.500",
  score: "M5 20V14M12 20V9M19 20V4",
  report: "M6 3H14L19 8V21H6ZM14 3V8H19M9 12H16M9 16H14",
  decide: "M20 5L9 17L4 12",
  hub: "M12 2.5 20.5 7v10L12 21.5 3.5 17V7ZM3.5 7 12 11.5 20.5 7M12 11.5v10",
  agent: "M4 5h16v14H4ZM8 10l3 2.5L8 15M13 15h3.5",
  machine: "M4 5h16v11H4ZM8.5 20h7M12 16v4",
  publisher:
    "M12 3 19.5 6v6c0 4.5-3 7.5-7.5 9-4.5-1.5-7.5-4.5-7.5-9V6ZM8.5 12l2.5 2.5 4.5-5",
  key: "M12 15.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0M11 12.500 19.5 4M16 7.5l3 3",
  internet:
    "M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0ZM3.5 12h17M12 3.5c-5 5-5 12 0 17 5-5 5-12 0-17Z",
  model: "M12 3 14 10 21 12 14 14 12 21 10 14 3 12 10 10Z",
  research: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6",
  requirements: "M5 6h1m4 0h10M5 12h1m4 0h10M5 18h1m4 0h10",
  architecture: "M3 16h6v5H3zM15 16h6v5h-6zM9 3h6v5H9zm3 5v4m-6 4v-4h12v4",
  prototype: "M3 4H21V20H3ZM3 9H21M9 9V20",
  plan: "M6 4h15v14H6zM3 8v13h14M10 9h7m-7 4h4",
} as const;
export type Sign = keyof typeof SIGNS;

/** A change on its lane, 440 by 72: the road it has travelled, the stops on
    it, and the detour a repair takes. */
export interface LaneRoad {
  route: string;
  /** Drawn in amber over the route: the stretch that was a repair. */
  detour?: string;
  stops: readonly { x: number; y: number; repair?: boolean }[];
  /** The mark where the change is: an arrow, a question's diamond, none. */
  end?: "arrow" | "question";
  /** The arrow of a change that goes back to be repaired. */
  back?: string;
}
export type LaneState = "ready" | "question" | "repair" | "moving";
export const LANES: Record<LaneState, LaneRoad> = {
  ready: {
    route: "M0 36H145C175 36 165 61 195 61H234C264 61 254 36 284 36H440",
    detour: "M145 36C175 36 165 61 195 61H234C264 61 254 36 284 36",
    stops: [
      { x: 50, y: 36 },
      { x: 145, y: 36 },
      { x: 215, y: 61, repair: true },
      { x: 284, y: 36 },
      { x: 379, y: 36 },
    ],
    end: "arrow",
  },
  question: {
    route: "M0 36H284",
    stops: [
      { x: 50, y: 36 },
      { x: 145, y: 36 },
    ],
    end: "question",
  },
  repair: {
    route: "M0 36H264C314 36 322 7 284 7H185C156 7 152 36 196 36H260",
    stops: [
      { x: 50, y: 36 },
      { x: 145, y: 36 },
      { x: 284, y: 34 },
    ],
    back: "M236 1L228 7 236 13",
  },
  moving: {
    route: "M0 36H215",
    stops: [
      { x: 50, y: 36 },
      { x: 145, y: 36 },
      { x: 215, y: 36 },
    ],
  },
};

/** The dust over the isometric floor, a path of dots per brightness. */
export const DUST: readonly { opacity: number; d: string }[] = [
  {
    opacity: 0.22,
    d: "M-35 30h0M376 517h0M765 348h0M340 344h0M500 370h0M42 46h0M492 81h0M721 274h0M910 93h0M858 257h0M128 300h0M307 156h0M-99 331h0M129 371h0M18 246h0M147 253h0M371 225h0M20 234h0M576 72h0M733 194h0M594 111h0M275 285h0M54 453h0M3 15h0M337 410h0M24 321h0M876 514h0M16 520h0M40 69h0M726 122h0M970 323h0M104 75h0M804 437h0M129 77h0M203 440h0M330 255h0M216 242h0M525 233h0",
  },
  {
    opacity: 0.37,
    d: "M128 25h0M109 89h0M307 429h0M678 99h0M441 44h0M647 166h0M401 167h0M452 224h0M14 234h0M544 217h0M710 469h0M438 438h0M213 163h0M134 273h0M157 131h0M664 448h0M170 484h0M782 362h0M289 459h0M240 416h0M676 2h0M896 158h0M543 244h0M168 307h0M936 271h0M40 250h0M513 106h0M440 517h0M4 94h0M466 45h0M531 373h0M121 391h0M355 204h0M295 408h0M578 28h0",
  },
  {
    opacity: 0.64,
    d: "M401 228h0M469 6h0M155 387h0M678 284h0M329 273h0M46 175h0M185 252h0M641 224h0M30 394h0M829 3h0M439 512h0M117 305h0M75 497h0M238 271h0M766 216h0M311 319h0M592 21h0M470 497h0M856 55h0M101 62h0M831 292h0M345 59h0M-19 83h0M48 9h0M223 448h0M519 8h0M136 109h0M218 278h0M331 351h0M167 268h0M-27 378h0M624 416h0M744 25h0M580 421h0M408 273h0M42 285h0M943 409h0",
  },
];

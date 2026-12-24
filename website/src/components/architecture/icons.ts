/** The figures' symbols, each drawn on a 24-unit square with a 1.75 stroke. */
export const ICONS = {
  person:
    "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4.5 20.5c.6-4 3.6-6 7.5-6s6.9 2 7.5 6",
  hub: "M12 2.5 20.5 7v10L12 21.5 3.5 17V7ZM3.5 7 12 11.5 20.5 7M12 11.5v10",
  machine: "M4 5h16v11H4ZM8.5 20h7M12 16v4",
  agent: "M4 5h16v14H4ZM8 10l3 2.5L8 15M13 15h3.5",
  tracker: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
  pull: "M6 8.5v7M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5V9q0-3-3-3h-2.5M15 3.5 12.5 6 15 8.5",
  publisher:
    "M12 3 19.5 6v6c0 4.5-3 7.5-7.5 9-4.5-1.5-7.5-4.5-7.5-9V6ZM8.5 12l2.5 2.5 4.5-5",
  key: "M8 11.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM11 12.5 19.5 4M16 7.5l3 3",
  records:
    "M12 3.5c4.5 0 7.5 1.2 7.5 2.800S16.5 9 12 9 4.5 7.9 4.5 6.300 7.5 3.5 12 3.5ZM4.5 6.300v11.400c0 1.600 3 2.800 7.5 2.800s7.5-1.2 7.5-2.800V6.300M4.5 12c0 1.600 3 2.800 7.5 2.800s7.5-1.2 7.5-2.800",
  // The states: each goes with a word, so none rests on its color.
  ok: "M5 12.5 10 17.5 19.5 7",
  stop: "M6 6l12 12M18 6 6 18",
  wait: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V12l3 2",
} as const;

export type IconName = keyof typeof ICONS;

/** What a part says about itself: passed, refused, waiting, or nothing. */
export type Tone = "plain" | "ok" | "stop" | "wait";

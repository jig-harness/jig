// expect: 0
export const A = ["--expected-revision", "3"];
export const B = ["--force"];
export const C = ["--expected-revision=3"];
export const D = { flag: "--dry-run" };
// Separators and dashes that are not flags.
export const E = ["---", "--", "-x", "a--b"];
export const F = "--";
// Messages that start with a flag's name.
export const H = "--limit takes a number";
export const I = "--abort), then run it again";
export const G = ["--format='%H'"];

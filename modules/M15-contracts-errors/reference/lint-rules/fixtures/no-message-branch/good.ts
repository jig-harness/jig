// expect: 0
export function a(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof RangeError) return "range";
    if ((e as { code?: string }).code === "ENOENT") return "missing";
    throw e;
  }
}
// Inside one, what is not a test of the message, or is one the rule leaves to
// review: another string method in the chain, bracket access.
export function b(fn: () => void, seen: string[], code: string): string {
  try {
    fn();
  } catch (e) {
    const err = e as { code: string; message: string };
    if (seen.includes(err.message)) return "in a list";
    if (err.code.toLowerCase() === code) return "folded code";
    if (err.message > code) return "order";
    if (err.message.trim() === code) return "another method";
    if (err["message"] === code) return "bracket access";
    return err.message.slice(1);
  }
  return "";
}
// Outside a catch clause a message is not a caught error's.
export const warnings = (events: { message: string }[]) =>
  events.filter((ev) => ev.message.startsWith("warn"));
export function describe(e: Error): string {
  return e.message === "" ? "(no message)" : e.message;
}
export const settled = (p: Promise<void>) =>
  p.catch((e: Error) => (e.message.includes("x") ? "x" : "other"));

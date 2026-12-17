/** The files of a study's own directory, beside `sealed.json` and the packet. None of them quotes a finding. */

/** What the last run says beside its attempts. */
export const RUN_FILE = "run.json";
/** Which report each item of the packet came from. */
export const KEY_FILE = "key.json";
/** The durable verdicts of the grader's file, without its evidence or reasons. */
export const GRADES_FILE = "grades.json";
/** The sanitized evidence and reasons of the grader's file, which expiry removes. */
export { GRADES_TEXT_FILE } from "../store/location.ts";

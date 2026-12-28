// Scope: the additive browser route where a person keeps the repositories they
// choose to see. Older Hubs answer 404. An empty payload reads the choice, and
// a null list stands for every repository, also those added later.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import * as s from "./rolling-upgrade/shape.ts";

export const WORKING_SET_PATH = "/feed/working-set";
/** As many as `work.list` takes in its filter, which is how a page applies it. */
export const MAX_WORKING_SET_REPOS = 100;
export const MAX_WORKING_SET_BYTES = 32_768;

const id = s.text(s.IDENTIFIER_PATTERN);
const slug = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const repos = s.nullable(s.listOf(s.text(slug), 0, MAX_WORKING_SET_REPOS));
const rev = s.safeInt(0);
const h = { kind: s.literal("working-set"), v: s.literal(1), id };
const REQ = s.closed({
  ...h,
  payload: s.closed({}, { repositories: repos, expectedRevision: rev }),
});
const RES = s.closed({
  ...h,
  replyTo: id,
  payload: s.closed({ repositories: repos, revision: rev }),
});

export type WorkingSetRequest = s.ReadShape<typeof REQ>;
export type WorkingSetReply = s.ReadShape<typeof RES>;
export type WorkingSetState = WorkingSetReply["payload"];

export const isWorkingSetRequest = (x: unknown): x is WorkingSetRequest => {
  const r = REQ(x, "working-set");
  const p = r.ok ? r.value.payload : undefined;
  return (
    !!p && (p.repositories === undefined) === (p.expectedRevision === undefined)
  );
};
export const isWorkingSetReply = (x: unknown): x is WorkingSetReply =>
  RES(x, "working-set").ok;

export const WORKING_SET_ROUTE: RouteBinding = {
  name: "working-set",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: WORKING_SET_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "state-idempotent",
  capabilities: ["work.read"],
  request: { kind: "working-set", check: isWorkingSetRequest },
  replies: [{ kind: "working-set", check: isWorkingSetReply }],
  deliveries: [],
};

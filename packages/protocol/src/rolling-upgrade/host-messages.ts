// Scope: what a host and the Hub say to each other during a rolling upgrade: a
// `host.hello` v2, which adds the packages that the host runs, and the request
// for one switch. Version 1 of the hello keeps its frozen contract.
import {
  type HostHelloReply,
  type HostHelloRequest,
  isHostHelloReply,
  isHostHelloRequest,
} from "../contract/entry.ts";
import {
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  type ShapeReader,
  text,
} from "./shape.ts";
import { HOST_OPTIONS, HOST_PACKAGES } from "./schemas.ts";

export const HELLO_V2_PATH = "/v1/hello";
export const SWITCH_PATH = "/v1/rollout/switch";

const digest = text(DIGEST_PATTERN);
const id = text(IDENTIFIER_PATTERN);
const step = text(/^[a-z][a-z0-9-]{0,63}$/);

/** What the host measured of its own installation when it started. */
export const HELLO_V2_INSTALLED_SHAPE = closed(
  { platform: text(/^[a-z][a-z0-9-]{1,31}$/), ...HOST_PACKAGES },
  HOST_OPTIONS,
);
export type InstalledPackages = ReadShape<typeof HELLO_V2_INSTALLED_SHAPE>;

const reserved = {
  reservationId: id,
  fromStep: step,
  toStep: step,
  expiresAtMs: safeInt(1),
};

/** Where this host stands. `step` is null while no transition is under way. */
export const HELLO_V2_ROLLOUT_SHAPE = closed({
  generation: safeInt(0),
  step: nullable(step),
  /** The packages that the Hub checked against its approved transition, for the
   * host and the process that this signed reply names. Null when no transition
   * is under way, or when none of its steps was tested with them. */
  selection: nullable(
    closed({
      transitionId: id,
      sourceManifestDigest: digest,
      targetManifestDigest: digest,
      packages: closed(HOST_PACKAGES, HOST_OPTIONS),
    }),
  ),
  reservation: nullable(closed(reserved)),
});
export type HostStanding = ReadShape<typeof HELLO_V2_ROLLOUT_SHAPE>;

type Payload<T extends { payload: unknown }> = T["payload"];
export interface HelloV2Request extends Omit<HostHelloRequest, "v"> {
  readonly v: 2;
  readonly payload: Payload<HostHelloRequest> & {
    readonly installed: InstalledPackages;
  };
}
export interface HelloV2Reply extends Omit<HostHelloReply, "v"> {
  readonly v: 2;
  readonly payload: Payload<HostHelloReply> & {
    readonly rollout: HostStanding;
  };
}

/** Whether `value` is a version 1 message with one more field in its payload,
 * so that the frozen contract still decides everything else. */
function extendsHello<Extra>(
  value: unknown,
  isHello: (value: unknown) => boolean,
  field: string,
  shape: ShapeReader<Extra>,
): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { v, payload, ...message } = value as Record<string, unknown>;
  if (v !== 2 || typeof payload !== "object" || payload === null) return false;
  const { [field]: extra, ...first } = payload as Record<string, unknown>;
  return (
    shape(extra, field).ok && isHello({ ...message, v: 1, payload: first })
  );
}

export const isHelloV2Request = (value: unknown): value is HelloV2Request =>
  extendsHello(
    value,
    isHostHelloRequest,
    "installed",
    HELLO_V2_INSTALLED_SHAPE,
  );

export const isHelloV2Reply = (value: unknown): value is HelloV2Reply =>
  extendsHello(value, isHostHelloReply, "rollout", HELLO_V2_ROLLOUT_SHAPE);

export const SWITCH_REQUEST_SHAPE = closed({
  kind: literal("rollout.switch"),
  v: literal(1),
  id,
  payload: closed({ reservationId: id, generation: safeInt(1) }),
});
export type SwitchRequest = ReadShape<typeof SWITCH_REQUEST_SHAPE>;

/** One permission for one switch: exactly these packages, until it ends. */
export const SWITCH_REPLY_SHAPE = closed({
  kind: literal("rollout.switch"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    ...reserved,
    permissionId: id,
    generation: safeInt(1),
    targetManifestDigest: digest,
    packages: closed(HOST_PACKAGES, HOST_OPTIONS),
    serverTimeMs: safeInt(1),
  }),
});
export type SwitchReply = ReadShape<typeof SWITCH_REPLY_SHAPE>;

export const isSwitchRequest = (value: unknown): value is SwitchRequest =>
  SWITCH_REQUEST_SHAPE(value, "rollout.switch").ok;

export const isSwitchReply = (value: unknown): value is SwitchReply =>
  SWITCH_REPLY_SHAPE(value, "rollout.switch").ok;

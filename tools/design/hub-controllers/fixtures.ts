/**
 * One deterministic fixture handler for each cutover Hub signature. A
 * fixture answers its declared reply from the recorded samples the contract
 * check already holds (`definitionSamples`), so it invents no message: a
 * webhook is acknowledged with the `202` the catalog names and no body, a
 * delivery signature hands over the message it delivers, and a signature
 * with no wire message of its own (`feed.watch`) answers nothing.
 */
import {
  fixtureHandler,
  type Handler,
  type Mounting,
  type Skeleton,
} from "./skeleton.ts";
import type { Signature } from "./signatures.ts";

/** Samples by definition name, as `definitionSamples` returns them. */
export type Samples = ReadonlyMap<string, readonly unknown[]>;

/** The definition a schema reference names: `host.schema.json#/$defs/x` → `x`. */
export const definitionOf = (schemaRef: string): string =>
  schemaRef.split("#/$defs/")[1] ?? "";

/** Every definition a signature's messages name. */
export function definitionsOf(signatures: readonly Signature[]): string[] {
  const refs = signatures.flatMap((s) => [
    ...(s.requestSchemaRef ? [s.requestSchemaRef] : []),
    ...(s.replySchemaRef ? [s.replySchemaRef] : []),
    ...s.alternates.map((a) => a.schemaRef),
    ...s.events.map((e) => e.schemaRef),
  ]);
  return [...new Set(refs.map(definitionOf))];
}

/** The first recorded sample of a definition. */
export const sampleOf = (
  samples: Samples,
  schemaRef: string | undefined,
): unknown =>
  schemaRef === undefined
    ? undefined
    : samples.get(definitionOf(schemaRef))?.[0];

/** The message a signature's fixture answers with, or delivers on a hub-to-client route. */
function messageOf(s: Signature, delivers: boolean, samples: Samples): unknown {
  return delivers
    ? sampleOf(samples, s.requestSchemaRef)
    : sampleOf(samples, s.replySchemaRef);
}

/** The fixture handler for one signature. */
export function fixtureFor(s: Signature, samples: Samples): Handler {
  const webhook = s.endpoints.some((e) => e.listener === "webhooks");
  return fixtureHandler((call) => {
    if (webhook) return { status: 202 };
    const delivers = call.endpoint.direction === "hub-to-client";
    return { status: 200, reply: messageOf(s, delivers, samples) };
  });
}

/** The signatures a Hub server serves at cutover. */
export const cutoverHub = (signatures: readonly Signature[]): Signature[] =>
  signatures.filter((s) => s.status === "cutover" && s.boundary === "hub");

/** Mounts a fixture on every cutover Hub signature; the outcome of each. */
export function mountFixtures(
  skeleton: Skeleton,
  signatures: readonly Signature[],
  samples: Samples,
): { signature: Signature; mounting: Mounting }[] {
  return cutoverHub(signatures).map((signature) => ({
    signature,
    mounting: skeleton.mount(signature.key, fixtureFor(signature, samples)),
  }));
}

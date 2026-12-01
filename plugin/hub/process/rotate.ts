/**
 * `jig hub rotate webhook <source> [--finish]`: rotates a webhook source's
 * secret in the hub's own directory (`webhook-secrets.ts`), as the hub's
 * OS user. The running hub reads the changed file on its next delivery.
 */
import { userInfo } from "node:os";
import { join } from "node:path";
import type { WebhookSource } from "../core/webhook-operations.ts";
import { hubHome } from "./settings.ts";
import { rotateWebhookSecret, secretsPath } from "./webhook-secrets.ts";

/** Rotates `source`'s secret, or finishes its rotation; the exit code. */
export function rotateWebhook(
  source: WebhookSource,
  finish: boolean,
  directory: string = join(hubHome(), "secrets"),
): number {
  const rotated = rotateWebhookSecret(directory, source, finish, {
    uid: userInfo().uid,
  });
  if (!rotated.ok) {
    console.error(`jig hub rotate webhook: ${rotated.failure.reason}`);
    return 1;
  }
  const path = secretsPath(directory, source);
  if (rotated.value.secret === null) {
    console.log(
      `${source}: the older secret is dropped; ${path} holds the newer alone.`,
    );
    return 0;
  }
  console.log(rotated.value.secret);
  console.error(
    rotated.value.live === 1
      ? `${source}: the secret above is the first in ${path}. Paste it into the ${source === "github" ? "GitHub App's" : "Linear application's"} webhook settings; it is not shown again.`
      : `${source}: the secret above is live beside the older one in ${path}; the hub takes either. Paste it into the ${source === "github" ? "GitHub App's" : "Linear application's"} webhook settings, then run jig hub rotate webhook ${source} --finish. It is not shown again.`,
  );
  return 0;
}

/**
 * `jig hub rotate webhook <source> [--finish | --secret-stdin]`: rotates a
 * webhook source's secret in the hub's own directory
 * (`webhook-secrets.ts`), as the hub's OS user. Without an option it makes
 * a fresh secret and prints it once; with `--secret-stdin` it takes the
 * secret the sender made (Linear makes a webhook's own) from standard
 * input and prints nothing of it. The running hub reads the changed file
 * on its next delivery.
 */
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { attempt } from "../../shared/outcome.ts";
import type { WebhookSource } from "../core/webhook-operations.ts";
import { hubHome } from "./settings.ts";
import {
  type Rotation,
  rotateWebhookSecret,
  secretsPath,
} from "./webhook-secrets.ts";

/** Where the sender's settings take the secret. */
function senderSettings(source: WebhookSource): string {
  return source === "github" ? "GitHub App's" : "Linear application's";
}

/** Rotates `source`'s secret as `rotation` says; the exit code. */
export function rotateWebhook(
  source: WebhookSource,
  rotation: Rotation,
  directory: string = join(hubHome(), "secrets"),
): number {
  const rotated = rotateWebhookSecret(directory, source, rotation, {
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
  if (rotation.kind === "given") {
    console.error(
      rotated.value.live === 1
        ? `${source}: the secret read is the first in ${path}.`
        : `${source}: the secret read is live beside the older one in ${path}; the hub takes either. Once the older webhook is retired, run jig hub rotate webhook ${source} --finish.`,
    );
    return 0;
  }
  console.log(rotated.value.secret);
  console.error(
    rotated.value.live === 1
      ? `${source}: the secret above is the first in ${path}. Paste it into the ${senderSettings(source)} webhook settings; it is not shown again.`
      : `${source}: the secret above is live beside the older one in ${path}; the hub takes either. Paste it into the ${senderSettings(source)} webhook settings, then run jig hub rotate webhook ${source} --finish. It is not shown again.`,
  );
  return 0;
}

/** Rotates `source`'s secret to the one standard input holds; the exit code. */
export function rotateWebhookFromStdin(source: WebhookSource): number {
  const read = attempt(
    "unreadable",
    "cannot read the secret from standard input",
    () => readFileSync(0, "utf8"),
  );
  if (!read.ok) {
    console.error(`jig hub rotate webhook: ${read.failure.reason}`);
    return 1;
  }
  return rotateWebhook(source, { kind: "given", secret: read.value });
}

import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
} from "./hub-enrollment-fixture.ts";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const root = join(import.meta.dirname, "../..");

test("the installed dispatcher and administration commands carry one host and one viewer through their lives", async () => {
  await prepareProtocol();
  using scratch = enrollmentScratch({ realTime: true });
  const cwd = scratch.directory;
  const [dispatcher] = await Promise.all(
    ["dispatcher", "hub"].map((name) =>
      buildPackage(root, `packages/${name}`, join(cwd, name)),
    ),
  );
  for (const name of ["dispatcher", "hub"])
    expect(readdirSync(join(cwd, name)).sort()).toEqual([
      "main.js",
      "package.json",
    ]);
  await using hub = await openHub(scratch, "hub", {
    hostPackage: dispatcher?.digest ?? "",
  });
  const { databasePath } = hub.config;
  const address = { hostname: "127.0.0.1", port: 0 };
  const digest = "a".repeat(64);
  // The commands read the Hub's own configuration and open no storage.
  writeFileSync(
    join(cwd, "signer"),
    generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
  writeFileSync(join(cwd, "anchor"), "postgres://writer@127.0.0.1:1/unused");
  writeFileSync(join(cwd, "front"), FRONT_SECRET);
  writeFileSync(
    join(cwd, "config.json"),
    JSON.stringify({
      instanceId: "hub",
      generation: 1,
      databasePath,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      compatiblePackageDigests: [],
      expectedRelayDigest: digest,
      relayPath: cwd,
      recoveryUrlFile: join(cwd, "anchor"),
      recoveryOperatorUrlFile: join(cwd, "anchor"),
      signingKeyFile: join(cwd, "signer"),
      frontSecretFile: join(cwd, "front"),
      authMode: "front",
      dashboardOrigin: "http://viewer.test",
      listeners: { webhooks: address, host: address, feed: address },
      shutdownMs: 2000,
    }),
  );
  const env = installEnv(cwd, join(cwd, "denied.log"));
  const programs = enrollmentPrograms(cwd, env, [], hub.pin);
  expect(await programs.administer(["hosts"], 1)).toBe("hub-unreachable");
  const open = (fenceToken: number, instanceId: string) =>
    openAdministration(
      { databasePath, instanceId, fenceToken },
      {
        ...hub.admin,
        dispatch: createDispatch({
          storage: hub.hub,
          clock: { wallMs: scratch.clock.now },
          inTurn: (run) => run(),
          random: randomBytes,
        }),
      },
      console.error,
    );
  {
    await using _foreign = await open(1, "other");
    expect(await programs.administer(["hosts"], 1)).toStartWith(
      "instance-mismatch:",
    );
  }
  // A start that fences this Hub takes over its administration, and keeps it
  // when the fenced one publishes late or stops late.
  const fenced = await open(2, "fenced");
  await using _administration = await open(4, "hub");
  await using _late = await open(3, "late");
  await fenced[Symbol.asyncDispose]();
  expect(readdirSync(`${databasePath}.admin`).toSorted()).toEqual(["3", "4"]);
  expect(
    await programs.administer(["revoke", "host", "absent"], 1),
  ).toStartWith("not-found:");
  await programs.walk();
  await programs.walkViewer(hub.listeners.feed.origin);
  await hub.restart(0, "restore");
  await using _restored = await open(5, "hub");
  await programs.refusedGrants();
}, 60_000);

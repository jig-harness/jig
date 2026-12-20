// Scope: each thing the level-1 loop's forge publishes, done once in the
// checkout it runs in, with a publication guard that refuses when the first
// argument is `managed`; prints what each answered.
import { ghForge } from "../../../../packages/harness/src/skills/drive-pr/lib/local/gh-forge.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";

const forge = await ghForge();
const asked: string[] = [];
guardPublications((publication) => {
  asked.push(publication.act);
  return Promise.resolve(
    process.argv[2] === "managed"
      ? { reason: "authority-unverified: it is managed by a hub" }
      : null,
  );
});
const answers = {
  push: await forge.push(process.cwd(), "feature", "a".repeat(40)),
  reply: await forge.replyToThread("PRRT_a", "**rejected** — it is right."),
  resolve: await forge.resolveThread("PRRT_a"),
};
console.log(JSON.stringify({ answers, asked: asked.length }));

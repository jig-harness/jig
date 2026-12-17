// Probe whether the adapter preserves bytes. No enrollment or real credentials.
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { Elysia } from "elysia";
import { Value } from "typebox/value";
import { Poll } from "./contract";

const hub = generateKeyPairSync("ed25519");
const sender = generateKeyPairSync("ed25519");
export const signRequest = (body: string | Buffer) =>
  sign(null, Buffer.from(body), sender.privateKey).toString("base64");
export const publicKey = hub.publicKey;
function reply(status: number, kind: string) {
  const body = JSON.stringify({ kind });
  const digest = createHash("sha256").update(body).digest("hex");
  const frame = `jig-hub-reply-v1\ntrial\n1\nnonce\n${kind}\n1\n${status}\n${digest}`;
  return new Response(body, {
    status,
    headers: {
      "x-jig-signature": sign(
        null,
        Buffer.from(frame),
        hub.privateKey,
      ).toString("base64"),
    },
  });
}
export const host = new Elysia().post(
  "/v1/private-probe",
  { parse: "none" },
  async ({ request }) => {
    const raw = await request.bytes();
    const signature = Buffer.from(
      request.headers.get("signature") ?? "",
      "base64",
    );
    if (!verify(null, raw, sender.publicKey, signature))
      return reply(401, "error");
    let payload: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      payload = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError))
        throw error;
      return reply(400, "error");
    }
    return Value.Check(Poll, payload) ? reply(200, "ok") : reply(400, "error");
  },
);

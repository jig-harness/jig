// Scope: a stand-in for the delivery log of a GitHub App, which checks the App's
// token and sends again what it is asked to.
import { generateKeyPairSync, verify } from "node:crypto";
import type { Delivery } from "./hub-intake-fixture.ts";

/** GitHub accepts a redelivery request before sending the signed webhook. The
 * test controls when the attempt becomes visible in the API. */
export function appDeliveryLog(now: () => number) {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const entries: {
    id: number;
    guid: string;
    delivered_at: string;
    redelivery: boolean;
    status_code: number;
    repository_id: number | null;
    delivery: Delivery;
  }[] = [];
  const posts: number[] = [];
  const pages: string[] = [];
  let sent = 0;
  let holdPosts = false;
  function add(
    delivery: Delivery,
    status: number,
    original?: (typeof entries)[number],
    repositoryId: number | null = 1001,
  ) {
    const id = entries.length + 1;
    entries.push({
      id,
      guid: original?.guid ?? `delivery-${id}`,
      delivery,
      delivered_at: Temporal.Instant.fromEpochMilliseconds(now()).toString(),
      redelivery: original !== undefined,
      status_code: status,
      repository_id: repositoryId,
    });
  }
  return {
    add,
    posts,
    pages,
    holdRetries() {
      holdPosts = true;
    },
    key: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
    answer(request: Request) {
      const [header, claims, proof] = (
        request.headers.get("authorization") ?? ""
      )
        .slice(7)
        .split(".");
      if (
        !header ||
        !claims ||
        !proof ||
        !verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          keys.publicKey,
          Buffer.from(proof, "base64url"),
        )
      )
        return new Response(null, { status: 401 });
      const { iss, iat, exp } = JSON.parse(
        Buffer.from(claims, "base64url").toString(),
      );
      if (iss !== "42" || iat * 1000 > now() || exp * 1000 < now())
        return new Response(null, { status: 401 });
      const url = new URL(request.url);
      if (request.method === "POST") {
        if (holdPosts)
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          });
        const id = Number(url.pathname.split("/").at(-2));
        if (!entries[id - 1]) return new Response(null, { status: 404 });
        posts.push(id);
        return new Response(null, { status: 202 });
      }
      pages.push(url.search);
      const after = Number(url.searchParams.get("cursor") ?? Infinity);
      const visible = entries
        .filter(
          ({ id, delivered_at }) =>
            id < after &&
            Temporal.Instant.from(delivered_at).epochMilliseconds >=
              now() - 3 * 24 * 3_600_000,
        )
        .reverse();
      const page = visible.slice(0, 30);
      const headers =
        visible.length <= page.length
          ? {}
          : {
              link: `<https://api.github.com/app/hook/deliveries?cursor=${page.at(-1)?.id}>; rel="next"`,
            };
      return Response.json(
        page.map(({ delivery: _body, ...entry }) => entry),
        { headers },
      );
    },
    dropQueued() {
      sent = posts.length;
    },
    async sendQueued(send: (delivery: Delivery) => Promise<number>) {
      while (sent < posts.length) {
        const original = entries[(posts[sent++] ?? 0) - 1];
        if (!original) throw new Error("Missing GitHub delivery");
        add(original.delivery, await send(original.delivery), original);
      }
    },
  };
}

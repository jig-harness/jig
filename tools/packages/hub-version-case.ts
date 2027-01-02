// The Hub asked for its version by everybody who can reach it, as one line of
// JSON. hub-version.test.ts runs this in a process of its own, because what a
// build writes into a program holds for the whole process.
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import {
  asAlice,
  bearer,
  browser,
  frame,
  issue,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

using scratch = enrollmentScratch();
await using hub = await openHub(scratch, "hub", {
  // The dashboard's files as the Hub holds them after it loaded the package.
  relay: new Map([
    ["/relay.html", Buffer.from("<!doctype html><title>Jig</title>")],
    ["/relay.js", Buffer.from("export {};")],
  ]),
});
await hub.admin.allowViewer(terms);
const { feed } = hub.listeners;
/** The dashboard's files go to whoever asks at its address. */
const dashboard = { headers: { Host: new URL(ORIGIN).host } };
const question = frame("hub.version", {});

async function answer(path: string, init?: RequestInit) {
  const response = await fetch(`${feed.origin}${path}`, init);
  const headers = [...response.headers].flat().join("\n");
  return {
    status: response.status,
    told: `${headers}\n${await response.text()}`,
  };
}
const asked = (headers: Record<string, string>) =>
  answer("/feed/version", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(question),
  });

const made = await tokens(hub, await browser(hub), "issue", issue("version"));
const { token } = made.payload;
console.log(
  JSON.stringify({
    signedIn: {
      page: await asked(await browser(hub)),
      token: await asked(bearer(token)),
    },
    others: {
      nobody: await asked({}),
      "a wrong token": await asked(bearer("not-a-token")),
      "a name without the front's proof": await asked({
        "x-jig-viewer": asAlice["x-jig-viewer"],
      }),
      health: await answer("/health"),
      ready: await answer("/ready"),
      page: await answer("/", dashboard),
      script: await answer("/relay.js", dashboard),
      program: await answer("/main.js", dashboard),
      manifest: await answer("/package.json", dashboard),
    },
  }),
);

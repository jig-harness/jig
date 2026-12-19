import { expect, test } from "bun:test";
import { servedPeople } from "../../shared/machine-file/serve-config.ts";

test("serve[].forge takes an Enterprise Managed User and refuses a bot or a non-login", () => {
  const serve = (forge: string[]) =>
    servedPeople([{ name: "mona", forge, tracker: { github: "mona" } }]);
  const got = serve(["mona_acme"]);
  expect(got.ok && got.value[0]?.forge).toEqual(["mona_acme"]);
  for (const bad of ["example-bot[bot]", "@mona_acme", "mona/acme", "_mona"])
    expect(serve([bad]).ok).toBe(false);
  expect(serve(["mona_acme", "MONA_ACME"]).ok).toBe(false);
});

import { defaultGovernor } from "../../../outbound/budget.ts";
import { ledgerReport } from "../../../outbound/ledger.ts";
import { inProbe } from "../../../outbound/probe-share.ts";
import { jiraAuthorization } from "../../../../../packages/harness/src/shared/tracker/jira/credential.ts";
import { httpTransport } from "../../../../../packages/harness/src/shared/tracker/jira/transport.ts";

const base = "https://example.atlassian.net";
const otherBase = "https://other.atlassian.net";
const policy = process.argv[2] === "tenant" ? "tenant-app-quota" : "global-app-quota";
const auth = jiraAuthorization({ kind: "bearer", token: "fixture" });
let calls = 0;
const fetchImpl = Object.assign(
  async () => {
    calls++;
    return Response.json(
      { issues: [{ id: "1" }] },
      {
        headers: {
          "RateLimit-Policy": `"${policy}";q=30;w=3600`,
          RateLimit: `"${policy}";r=28;t=3500`,
        },
      },
    );
  },
  { preconnect: () => undefined },
);
const search = (site: string) => {
  const transport = httpTransport(site, auth, fetchImpl, defaultGovernor());
  return inProbe(() => transport({ method: "POST", path: "search/jql", probe: true }));
};
await search(base);
const target = policy === "tenant-app-quota" ? base : otherBase;
if (policy === "tenant-app-quota") await search(otherBase);
const refusal = await search(target).then(
  () => null,
  (error: unknown) => String(error),
);
const rows = ledgerReport({ caller: "probe" }).rows.map(
  ({ caller, requests, cost, unit }) => ({ caller, requests, cost, unit }),
);
console.log(JSON.stringify({ calls, refusal, rows }));

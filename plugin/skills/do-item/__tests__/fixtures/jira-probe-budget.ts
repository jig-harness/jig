import { defaultGovernor } from "../../../../shared/outbound/budget.ts";
import { ledgerReport } from "../../../../shared/outbound/ledger.ts";
import { inProbe } from "../../../../shared/outbound/probe-share.ts";
import { jiraAuthorization } from "../../scripts/lib/tracker/jira/credential.ts";
import { httpTransport } from "../../scripts/lib/tracker/jira/transport.ts";

const base = "https://example.atlassian.net";
const auth = jiraAuthorization({ kind: "bearer", token: "fixture" });
let calls = 0;
const fetchImpl = Object.assign(
  async () => {
    calls++;
    return Response.json(
      { issues: [{ id: "1" }] },
      {
        headers: {
          "RateLimit-Policy": '"global-app-quota";q=30;w=3600',
          RateLimit: '"global-app-quota";r=28;t=3500',
        },
      },
    );
  },
  { preconnect: () => undefined },
);
const transport = httpTransport(base, auth, fetchImpl, defaultGovernor());
const search = () =>
  inProbe(() => transport({ method: "POST", path: "search/jql", probe: true }));
await search();
const refusal = await search().then(
  () => null,
  (error: unknown) => String(error),
);
const rows = ledgerReport({ caller: "probe" }).rows.map(
  ({ caller, requests, cost, unit }) => ({ caller, requests, cost, unit }),
);
console.log(JSON.stringify({ calls, refusal, rows }));

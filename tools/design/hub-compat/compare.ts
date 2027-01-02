// Scope: compares a stored release snapshot against the current hub-machine
// contract, route by route and direction by direction, and formats actionable
// failure messages.
import { gateKnownByOlderRelease } from "./compare-gates.ts";
import { compareSchemas } from "./compare-schema.ts";
import { declarationKey } from "./declarations.ts";
import type {
  CompatFinding,
  ContractSnapshot,
  DeclaredAddition,
  EndpointSnapshot,
  MessageSnapshot,
  RouteSnapshot,
} from "./types.ts";

function declarationsFor(
  declarations: readonly DeclaredAddition[],
  routeName: string,
  version: number,
  messageKind: string,
): DeclaredAddition[] {
  return declarations.filter(
    (d) =>
      d.route === routeName &&
      d.version === version &&
      d.message === messageKind,
  );
}

function findNewMessageDeclaration(
  declarations: readonly DeclaredAddition[],
  routeName: string,
  version: number,
  messageKind: string,
): DeclaredAddition | undefined {
  return declarations.find(
    (d) =>
      d.route === routeName &&
      d.version === version &&
      d.message === messageKind &&
      d.path === "$" &&
      ((d.change === "variant" &&
        d.discriminator.field === "kind" &&
        d.discriminator.value === messageKind) ||
        (d.change === "value" && d.value === messageKind)),
  );
}

function compareExistingHubMessages(
  baseline: ContractSnapshot,
  current: ContractSnapshot,
  routeKey: string,
  routeName: string,
  version: number,
  oldMessages: readonly MessageSnapshot[],
  newByKind: ReadonlyMap<string, MessageSnapshot>,
  declarations: readonly DeclaredAddition[],
  findings: CompatFinding[],
  matchedDeclarations?: Set<string>,
): void {
  for (const oldMsg of oldMessages) {
    const newMsg = newByKind.get(oldMsg.kind);
    if (newMsg === undefined) {
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: oldMsg.kind,
        direction: "hub-to-machine",
        path: "$",
        problem: `hub message "${oldMsg.kind}" was removed from route ${routeKey}`,
        remedy: `keep answering with "${oldMsg.kind}" until ${baseline.id} has left the 8-week compatibility window`,
      });
      continue;
    }
    const issues = compareSchemas(oldMsg.schema, newMsg.schema, {
      direction: "hub-to-machine",
      route: routeKey,
      message: oldMsg.kind,
      releaseId: baseline.id,
      beforeGates: baseline.gates,
      beforeDefs: baseline.definitions,
      afterDefs: current.definitions,
      declarations: declarationsFor(
        declarations,
        routeName,
        version,
        oldMsg.kind,
      ),
      ...(matchedDeclarations !== undefined ? { matchedDeclarations } : {}),
    });
    for (const issue of issues) {
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: oldMsg.kind,
        direction: "hub-to-machine",
        path: issue.path,
        problem: issue.problem,
        remedy: issue.remedy,
      });
    }
  }
}

function compareAddedHubMessages(
  baseline: ContractSnapshot,
  routeKey: string,
  routeName: string,
  version: number,
  oldKinds: ReadonlySet<string>,
  newMessages: readonly MessageSnapshot[],
  declarations: readonly DeclaredAddition[],
  findings: CompatFinding[],
  matchedDeclarations?: Set<string>,
): void {
  for (const newMsg of newMessages) {
    if (oldKinds.has(newMsg.kind)) continue;
    const found = findNewMessageDeclaration(
      declarations,
      routeName,
      version,
      newMsg.kind,
    );
    if (found !== undefined) {
      matchedDeclarations?.add(declarationKey(found));
      const leaked = gateKnownByOlderRelease(
        found,
        baseline.gates,
        baseline.id,
      );
      if (leaked === undefined) continue;
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: newMsg.kind,
        direction: "hub-to-machine",
        path: "$",
        problem: leaked,
        remedy: `use a new capability, message version, or opt-in header that ${baseline.id} does not know`,
      });
      continue;
    }
    findings.push({
      releaseId: baseline.id,
      releaseKind: baseline.kind,
      releasedAt: baseline.releasedAt,
      route: routeKey,
      message: newMsg.kind,
      direction: "hub-to-machine",
      path: "$",
      problem: `undeclared new hub message "${newMsg.kind}" added to existing route ${routeKey}`,
      remedy:
        `gate "${newMsg.kind}" behind a capability, message version, or opt-in header so ${baseline.id} never receives it, ` +
        `and declare it in packages/protocol/compatibility/declared-additions.json ` +
        `(route "${routeName}", version ${version}, message "${newMsg.kind}", path "$", change "variant", discriminator { "field": "kind", "value": "${newMsg.kind}" })`,
    });
  }
}

function compareHubMessages(
  baseline: ContractSnapshot,
  current: ContractSnapshot,
  routeKey: string,
  routeName: string,
  version: number,
  oldMessages: readonly MessageSnapshot[],
  newMessages: readonly MessageSnapshot[],
  declarations: readonly DeclaredAddition[],
  findings: CompatFinding[],
  matchedDeclarations?: Set<string>,
): void {
  const newByKind = new Map(newMessages.map((m) => [m.kind, m]));
  const oldKinds = new Set(oldMessages.map((m) => m.kind));
  compareExistingHubMessages(
    baseline,
    current,
    routeKey,
    routeName,
    version,
    oldMessages,
    newByKind,
    declarations,
    findings,
    matchedDeclarations,
  );
  compareAddedHubMessages(
    baseline,
    routeKey,
    routeName,
    version,
    oldKinds,
    newMessages,
    declarations,
    findings,
    matchedDeclarations,
  );
}

function endpointKey(ep: EndpointSnapshot): string {
  return `${ep.listener}|${ep.method}|${ep.path}|${ep.direction}|${ep.mcpTool ?? ""}`;
}

function endpointLabel(ep: EndpointSnapshot): string {
  const tool = ep.mcpTool ? ` (mcpTool "${ep.mcpTool}")` : "";
  return `${ep.listener} ${ep.method} ${ep.path}${tool}`;
}

function compareRouteEndpoints(
  baseline: ContractSnapshot,
  routeKey: string,
  oldRoute: RouteSnapshot,
  newRoute: RouteSnapshot,
  findings: CompatFinding[],
): void {
  const currentKeys = new Set(newRoute.endpoints.map(endpointKey));
  for (const ep of oldRoute.endpoints) {
    if (currentKeys.has(endpointKey(ep))) continue;
    const label = endpointLabel(ep);
    findings.push({
      releaseId: baseline.id,
      releaseKind: baseline.kind,
      releasedAt: baseline.releasedAt,
      route: routeKey,
      message: oldRoute.request?.kind ?? oldRoute.name,
      direction: "machine-to-hub",
      path: "$endpoint",
      problem: `endpoint ${label} was removed or changed on route ${routeKey}`,
      remedy: `keep serving ${label} until ${baseline.id} has left the 8-week compatibility window`,
    });
  }
}

function compareRouteRequest(
  baseline: ContractSnapshot,
  current: ContractSnapshot,
  routeKey: string,
  oldRoute: RouteSnapshot,
  newRoute: RouteSnapshot,
  findings: CompatFinding[],
): void {
  const oldReq = oldRoute.request;
  const newReq = newRoute.request;
  if (oldReq === undefined) {
    if (newReq !== undefined) {
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: newReq.kind,
        direction: "machine-to-hub",
        path: "$",
        problem: `route ${routeKey} previously had no request body and now requires "${newReq.kind}"`,
        remedy: `keep accepting bodiless requests on ${routeKey} until ${baseline.id} has left the 8-week compatibility window`,
      });
    } else if (oldRoute.bodiless === true && newRoute.bodiless !== true) {
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: oldRoute.name,
        direction: "machine-to-hub",
        path: "$",
        problem: `bodiless route ${routeKey} no longer accepts bodiless requests`,
        remedy: `keep accepting bodiless requests on ${routeKey} until ${baseline.id} has left the 8-week compatibility window`,
      });
    }
    return;
  }
  if (newReq === undefined) {
    findings.push({
      releaseId: baseline.id,
      releaseKind: baseline.kind,
      releasedAt: baseline.releasedAt,
      route: routeKey,
      message: oldReq.kind,
      direction: "machine-to-hub",
      path: "$",
      problem: `request body for ${routeKey} was removed`,
      remedy: `keep accepting the ${oldReq.kind} request until ${baseline.id} has left the 8-week compatibility window`,
    });
    return;
  }
  const reqIssues = compareSchemas(oldReq.schema, newReq.schema, {
    direction: "machine-to-hub",
    route: routeKey,
    message: oldReq.kind,
    releaseId: baseline.id,
    beforeGates: baseline.gates,
    beforeDefs: baseline.definitions,
    afterDefs: current.definitions,
    declarations: [],
  });
  for (const issue of reqIssues) {
    findings.push({
      releaseId: baseline.id,
      releaseKind: baseline.kind,
      releasedAt: baseline.releasedAt,
      route: routeKey,
      message: oldReq.kind,
      direction: "machine-to-hub",
      path: issue.path,
      problem: issue.problem,
      remedy: issue.remedy,
    });
  }
}

/** Compare one stored release snapshot against the current contract. */
export function compareSnapshots(
  baseline: ContractSnapshot,
  current: ContractSnapshot,
  declarations: readonly DeclaredAddition[],
  matchedDeclarations?: Set<string>,
): CompatFinding[] {
  const findings: CompatFinding[] = [];
  const routeKeys = Object.keys(baseline.routes).sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  for (const routeKey of routeKeys) {
    const oldRoute = baseline.routes[routeKey];
    if (oldRoute === undefined) continue;
    const newRoute = current.routes[routeKey];
    if (newRoute === undefined) {
      findings.push({
        releaseId: baseline.id,
        releaseKind: baseline.kind,
        releasedAt: baseline.releasedAt,
        route: routeKey,
        message: oldRoute.request?.kind ?? oldRoute.name,
        direction: "machine-to-hub",
        path: "$",
        problem: `route ${routeKey} was removed`,
        remedy: `keep serving ${routeKey} until ${baseline.id} has left the 8-week compatibility window`,
      });
      continue;
    }
    compareRouteEndpoints(baseline, routeKey, oldRoute, newRoute, findings);
    compareRouteRequest(
      baseline,
      current,
      routeKey,
      oldRoute,
      newRoute,
      findings,
    );
    compareHubMessages(
      baseline,
      current,
      routeKey,
      oldRoute.name,
      oldRoute.version,
      oldRoute.replies,
      newRoute.replies,
      declarations,
      findings,
      matchedDeclarations,
    );
    compareHubMessages(
      baseline,
      current,
      routeKey,
      oldRoute.name,
      oldRoute.version,
      oldRoute.deliveries,
      newRoute.deliveries,
      declarations,
      findings,
      matchedDeclarations,
    );
  }
  return findings;
}

/** Format one finding as an actionable line naming message, field, release and remedy. */
export function formatFinding(f: CompatFinding): string {
  const rel = `${f.releaseKind} ${f.releaseId} (${f.releasedAt})`;
  return (
    `[${f.direction}] ${f.route} (${f.message}) at ${f.path}: ${f.problem} ` +
    `— refused by ${rel}. Remedy: ${f.remedy}`
  );
}

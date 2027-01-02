// Scope: declaration matching, older-release gate-leakage checks, and remedy
// formatting for hub-to-machine compatibility findings.
import { declarationKey } from "./declarations.ts";
import type {
  ContractGates,
  DeclaredAddition,
  Direction,
  JsonSchema,
  VariantDiscriminator,
} from "./types.ts";

export interface SchemaIssue {
  readonly path: string;
  readonly problem: string;
  readonly remedy: string;
}

export interface CompareContext {
  readonly direction: Direction;
  readonly route: string;
  readonly message: string;
  readonly releaseId: string;
  readonly beforeGates: ContractGates;
  readonly beforeDefs: Readonly<Record<string, JsonSchema>>;
  readonly afterDefs: Readonly<Record<string, JsonSchema>>;
  readonly declarations: readonly DeclaredAddition[];
  readonly matchedDeclarations?: Set<string>;
}

const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b, true);

/** Return why `d.gate` is already known by the older release, or undefined if safe. */
export function gateKnownByOlderRelease(
  d: DeclaredAddition,
  beforeGates: ContractGates,
  releaseId: string,
): string | undefined {
  if (d.gate.kind === "capability") {
    if (beforeGates.capabilities.includes(d.gate.name)) {
      return `declared gate capability "${d.gate.name}" is already known by ${releaseId}, so older machines could receive this addition`;
    }
    return undefined;
  }
  if (d.gate.kind === "version") {
    const versions = beforeGates.versions[d.route] ?? [];
    if (versions.includes(d.gate.version)) {
      return `declared gate ${d.route} v${d.gate.version} is already spoken by ${releaseId}, so older machines could receive this addition`;
    }
    return undefined;
  }
  if (beforeGates.headers.includes(d.gate.name.toLowerCase())) {
    return `declared gate header "${d.gate.name}" is already known by ${releaseId}, so older machines could receive this addition`;
  }
  return undefined;
}

function declareFieldRemedy(ctx: CompareContext, path: string): string {
  return (
    `gate ${path} behind a capability, message version, or opt-in header so ${ctx.releaseId} never receives it, ` +
    `and declare it in packages/protocol/compatibility/declared-additions.json ` +
    `(route "${ctx.route.replace(/@v\d+$/, "")}", message "${ctx.message}", path "${path}", change "field")`
  );
}

function declareValueRemedy(
  ctx: CompareContext,
  path: string,
  value: unknown,
): string {
  return (
    `gate value ${JSON.stringify(value)} at ${path} behind a capability, message version, or opt-in header ` +
    `so ${ctx.releaseId} never receives it, and declare it in packages/protocol/compatibility/declared-additions.json ` +
    `(route "${ctx.route.replace(/@v\d+$/, "")}", message "${ctx.message}", path "${path}", change "value", value ${JSON.stringify(value)})`
  );
}

function declareVariantRemedy(
  ctx: CompareContext,
  path: string,
  disc: VariantDiscriminator | undefined,
): string {
  const detail = disc
    ? `, discriminator { "field": ${JSON.stringify(disc.field)}, "value": ${JSON.stringify(disc.value)} }`
    : "";
  return (
    `gate this new variant at ${path} behind a capability, message version, or opt-in header ` +
    `so ${ctx.releaseId} never receives it, and declare it in packages/protocol/compatibility/declared-additions.json ` +
    `(route "${ctx.route.replace(/@v\d+$/, "")}", message "${ctx.message}", path "${path}", change "variant"${detail})`
  );
}

export function keepRequestRemedy(ctx: CompareContext, detail: string): string {
  return `${detail} until ${ctx.releaseId} has left the 8-week compatibility window`;
}

export function keepReplyRemedy(ctx: CompareContext, detail: string): string {
  return `${detail} until ${ctx.releaseId} has left the 8-week compatibility window, or add a new message version`;
}

function matchDeclaration(
  ctx: CompareContext,
  found: DeclaredAddition | undefined,
  path: string,
  fallbackProblem: string,
  fallbackRemedy: string,
): SchemaIssue | undefined {
  if (found === undefined) {
    return { path, problem: fallbackProblem, remedy: fallbackRemedy };
  }
  ctx.matchedDeclarations?.add(declarationKey(found));
  const leaked = gateKnownByOlderRelease(found, ctx.beforeGates, ctx.releaseId);
  if (leaked !== undefined) {
    return {
      path,
      problem: leaked,
      remedy: `use a new capability, message version, or opt-in header that ${ctx.releaseId} does not know`,
    };
  }
  return undefined;
}

export function checkFieldDeclared(
  ctx: CompareContext,
  path: string,
  key: string,
): SchemaIssue | undefined {
  const found = ctx.declarations.find(
    (d) => d.change === "field" && d.path === path,
  );
  return matchDeclaration(
    ctx,
    found,
    path,
    `undeclared new field "${key}" added to hub answer`,
    declareFieldRemedy(ctx, path),
  );
}

export function checkValueDeclared(
  ctx: CompareContext,
  path: string,
  value: unknown,
  problem: string,
): SchemaIssue | undefined {
  const found = ctx.declarations.find(
    (d) => d.change === "value" && d.path === path && same(d.value, value),
  );
  return matchDeclaration(
    ctx,
    found,
    path,
    problem,
    declareValueRemedy(ctx, path, value),
  );
}

export function checkVariantDeclared(
  ctx: CompareContext,
  path: string,
  disc: VariantDiscriminator | undefined,
  label: string,
): SchemaIssue | undefined {
  const found =
    disc === undefined
      ? undefined
      : ctx.declarations.find(
          (d) =>
            d.change === "variant" &&
            d.path === path &&
            d.discriminator.field === disc.field &&
            same(d.discriminator.value, disc.value),
        );
  return matchDeclaration(
    ctx,
    found,
    path,
    `undeclared new variant (${label}) added to hub answer`,
    declareVariantRemedy(ctx, path, disc),
  );
}

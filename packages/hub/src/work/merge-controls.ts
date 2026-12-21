import {
  isProtectedPath,
  protectionGlob,
  protectionRule,
} from "@jig/protocol/protected-paths";
import { createHash } from "node:crypto";
import type {
  MergeCheckSummary,
  MergeControl,
  MergeWait,
  MergeWishRequest,
} from "@jig/protocol/contract";
import { globProblem, matchesGlob } from "../core/eligibility/glob.ts";
import type { MergeFileEvidence, MergeReason } from "../core/pull-readiness.ts";

const FIXED_PATHS = [
  ".github/**",
  ".config/**",
  "**/CODEOWNERS",
  "**/hooks/**",
  "**/.githooks/**",
  "**/.husky/**",
  "**/.lefthook/**",
];
const PATH_LIMIT = 50;

export interface MergeControlsInput {
  readonly permitted: boolean;
  readonly computer: boolean;
  readonly identityReady: boolean;
  readonly isolated: boolean;
  readonly closed: boolean;
  readonly files?: MergeFileEvidence;
  readonly reasons: readonly MergeReason[];
  readonly check?: MergeCheckSummary;
  readonly headSha?: string;
}

function safePath(path: string) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 512 &&
    path.isWellFormed() &&
    !path.includes("\0") &&
    path
      .split("/")
      .every(
        (component) =>
          component !== "" && component !== "." && component !== "..",
      )
  );
}

export function protectedPathsDigest(paths: readonly string[]) {
  return `sha256:${createHash("sha256").update(JSON.stringify(paths)).digest("hex")}`;
}

export function protectedPaths(files: MergeFileEvidence | undefined) {
  if (
    !files ||
    files.paths.length > 100_000 ||
    files.protectedGlobs.some(
      (glob) =>
        typeof glob !== "string" ||
        glob.startsWith("!!") ||
        globProblem(protectionGlob(glob)) !== null,
    ) ||
    !files.paths.every(safePath)
  )
    return undefined;
  const rules = files.protectedGlobs.map((glob) =>
    protectionRule(glob, (pattern) => (path) => matchesGlob(path, pattern)),
  );
  const regular = new Set(files.regularPaths);
  const paths = [
    ...new Set(
      files.paths.filter((path) =>
        isProtectedPath(
          path,
          FIXED_PATHS.some((glob) => matchesGlob(path, glob)),
          regular.has(path),
          rules,
        ),
      ),
    ),
  ].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { paths, digest: protectedPathsDigest(paths) };
}

type Controls = Pick<
  MergeControl,
  "button" | "whenReady" | "unavailable" | "waitsFor" | "protectedPaths"
>;

function unavailable(
  input: MergeControlsInput,
  paths: readonly string[],
): MergeControl["unavailable"] {
  const {
    permitted,
    identityReady,
    isolated,
    closed,
    reasons,
    check,
    computer,
  } = input;
  if (!permitted) return "not-permitted";
  if (closed) return "pull-closed";
  if (reasons.includes("hold") || reasons.includes("stop")) return "held";
  if (check?.verdict === "block" && check.headSha === input.headSha)
    return "failed-check";
  if (paths.length > PATH_LIMIT) return "too-many-protected-paths";
  if (paths.length > 0 && !computer) return "needs-computer";
  if (!identityReady || !isolated) return "no-merge-identity";
  return paths.length > 0 ? "protected-paths" : undefined;
}

function pathDetails(
  protectedSet: ReturnType<typeof protectedPaths>,
  full: boolean,
): Pick<Controls, "protectedPaths"> {
  if (!protectedSet?.paths.length) return {};
  const { paths, digest } = protectedSet;
  return {
    protectedPaths:
      full && paths.length <= PATH_LIMIT
        ? protectedSet
        : { digest, total: paths.length },
  };
}

function offerSwitch(
  files: MergeFileEvidence | undefined,
  waits: ReadonlySet<MergeWait>,
) {
  return (
    files?.whenReady === true &&
    !waits.has("check-failed") &&
    !waits.has("conflict")
  );
}

export function evaluateMergeControls(
  input: MergeControlsInput,
  full: boolean,
): Controls {
  const paths = protectedPaths(input.files);
  const waits = new Set<MergeWait>(input.reasons);
  if (!paths && !input.closed) waits.add("evidence");
  const why = unavailable(input, paths?.paths ?? []);
  const usable = why === undefined || why === "protected-paths";
  const needsCheck =
    input.files?.checkRequired &&
    !(input.check?.current && input.check.verdict === "pass");
  const button =
    usable && waits.size === 0
      ? needsCheck
        ? "check-and-merge"
        : "merge"
      : "none";
  if (button === "check-and-merge") waits.add("merge-check");
  return {
    button,
    whenReady:
      usable &&
      offerSwitch(input.files, waits) &&
      paths?.paths.length === 0 &&
      button === "none"
        ? "off"
        : "unavailable",
    waitsFor: [...waits],
    ...(why === undefined ? {} : { unavailable: why }),
    ...pathDetails(paths, full),
  };
}

export function wishRefusal(
  controls: Controls,
  payload: MergeWishRequest["payload"],
) {
  const { protectedPaths, unavailable: why } = controls;
  if (why === "held") return "work-held";
  if (why !== undefined && why !== "protected-paths") return "effect-forbidden";
  if (protectedPaths?.digest !== payload.protectedPathsDigest)
    return "effect-forbidden";
  if (payload.mode === "when-ready")
    return controls.whenReady === "off" ? undefined : "effect-forbidden";
  return controls.button === payload.mode ? undefined : "stale-revision";
}

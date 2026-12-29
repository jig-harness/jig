#!/usr/bin/env bun
/**
 * Vendors micromark 4 plus the GitHub Flavored Markdown table and
 * strikethrough extensions into `lib/vendor/` so `lib/markdown-code.ts` and
 * adopters copying `lib/` need no `node_modules` at runtime. Writes three
 * files beside `lib/vendor/js-yaml.*`:
 *
 *   lib/vendor/micromark.mjs      minified ESM bundle of tools/micromark-entry.ts
 *   lib/vendor/micromark.d.mts    self-contained type declarations for the bundle
 *   lib/vendor/micromark.LICENSE  MIT licence texts of every bundled package
 *
 * Before writing or checking outputs, every resolved bundle input, manifest,
 * and licence file is verified against `.config/vendored-sources.yaml` and
 * `bun.lock` via `scripts/vendored-sources.ts` (exiting 2 on source mismatch).
 *
 * Usage:
 *   bun tools/vendor-micromark.ts           write the three files
 *   bun tools/vendor-micromark.ts --check   exit 1 naming each stale file
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import { vendorMain } from "./plugin/vendor-main.ts";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = "tools/micromark-entry.ts";
export const VENDOR_DIR = "lib/vendor";
const COMMAND = "bun tools/vendor-micromark.ts";
const PINNED_PACKAGES = [
  "micromark",
  "micromark-extension-gfm-table",
  "micromark-extension-gfm-strikethrough",
] as const;

export class VendorError extends Error {
  override name = "VendorError";
}

export class VendorSourceError extends VendorError {
  override name = "VendorSourceError";
}

export interface PackageMeta {
  name: string;
  version: string;
  license: string;
  licenseFile: string;
  licenseText: string;
  packageDir: string;
}

export type ClassifiedInput =
  | { readonly kind: "entry" }
  | {
      readonly kind: "package";
      readonly packageDir: string;
      readonly packageName: string;
      readonly fileInPackage: string;
      readonly hoisted: boolean;
    };

interface BundledPackageInput {
  readonly packageDir: string;
  readonly packageName: string;
  readonly hoisted: boolean;
  readonly files: Set<string>;
}

/** Classify one bun build metafile input path; reject anything outside ENTRY and node_modules. */
export function classifyMetafileInput(inputPath: string): ClassifiedInput {
  const normalized = inputPath.replaceAll("\\", "/");
  if (normalized === ENTRY) return { kind: "entry" };
  const marker = "node_modules/";
  const at = normalized.lastIndexOf(marker);
  if (at < 0)
    throw new VendorError(
      `unexpected bundle input outside node_modules: ${inputPath}`,
    );
  const prefix = normalized.slice(0, at + marker.length);
  const rest = normalized.slice(at + marker.length);
  const parts = rest.split("/");
  const first = parts[0];
  if (!first || first.startsWith("."))
    throw new VendorError(`unclassified node_modules input: ${inputPath}`);
  const scoped = first.startsWith("@");
  const pkgSegments = scoped ? 2 : 1;
  const packageName = scoped ? `${first}/${parts[1] ?? ""}` : first;
  if (scoped && !parts[1])
    throw new VendorError(`incomplete scoped package input: ${inputPath}`);
  const fileInPackage = parts.slice(pkgSegments).join("/");
  if (!fileInPackage)
    throw new VendorError(`bundle input names no file: ${inputPath}`);
  const packageDir = `${prefix}${packageName}`;
  return {
    kind: "package",
    packageDir,
    packageName,
    fileInPackage,
    hoisted: packageDir === `node_modules/${packageName}`,
  };
}

/** Read and validate package.json and a non-empty MIT licence from one resolved package directory. */
export function readPackageMetaFromDir(
  root: string,
  packageDir: string,
  expectedName: string,
): PackageMeta {
  const dir = join(root, packageDir);
  const raw: unknown = JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  );
  if (!isRecord(raw) || typeof raw.version !== "string")
    throw new VendorError(`${packageDir}/package.json names no version`);
  if (raw.name !== expectedName)
    throw new VendorError(
      `${packageDir}/package.json declares name ${String(raw.name)}, expected ${expectedName}`,
    );
  const license = typeof raw.license === "string" ? raw.license : "";
  if (license !== "MIT")
    throw new VendorError(
      `bundled package ${expectedName}@${raw.version} has non-MIT license: ${license || "(missing)"}`,
    );
  const licenseFile = readdirSync(dir)
    .sort((a, b) => a.localeCompare(b))
    .find((entry) => /^licen[cs]e(?:\..+)?$/i.test(entry));
  if (!licenseFile)
    throw new VendorError(
      `bundled package ${expectedName}@${raw.version} has no license file`,
    );
  const licenseText = readFileSync(join(dir, licenseFile), "utf8").trim();
  if (licenseText.length === 0)
    throw new VendorError(
      `bundled package ${expectedName}@${raw.version} has an empty license file (${licenseFile})`,
    );
  return {
    name: expectedName,
    version: raw.version,
    license,
    licenseFile,
    licenseText,
    packageDir,
  };
}

function collectBundledPackages(
  inputs: Record<string, unknown>,
): BundledPackageInput[] {
  const byDir = new Map<string, BundledPackageInput>();
  for (const inputPath of Object.keys(inputs)) {
    const classified = classifyMetafileInput(inputPath);
    if (classified.kind === "entry") continue;
    if (!classified.hoisted)
      throw new VendorSourceError(
        `nested dependency copy is not verifiable against bun.lock: ${classified.packageDir}`,
      );
    let entry = byDir.get(classified.packageDir);
    if (!entry) {
      entry = {
        packageDir: classified.packageDir,
        packageName: classified.packageName,
        hoisted: classified.hoisted,
        files: new Set<string>(),
      };
      byDir.set(classified.packageDir, entry);
    }
    entry.files.add(classified.fileInPackage);
  }
  return [...byDir.values()].sort(
    (a, b) =>
      a.packageName.localeCompare(b.packageName) ||
      a.packageDir.localeCompare(b.packageDir),
  );
}

function bundleMicromark(
  root: string,
  banner: string,
): { code: string; bundled: BundledPackageInput[] } {
  const scratch = mkdtempSync(join(tmpdir(), "vendor-micromark-"));
  try {
    const out = join(scratch, "micromark.mjs");
    const metafile = join(scratch, "meta.json");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        ENTRY,
        "--target=bun",
        "--format=esm",
        "--minify",
        `--banner=${banner}`,
        `--outfile=${out}`,
        `--metafile=${metafile}`,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (build.exitCode !== 0)
      throw new VendorError(
        `bun build ${ENTRY} failed (exit ${build.exitCode}):\n${build.stderr.toString()}`,
      );
    const meta: unknown = JSON.parse(readFileSync(metafile, "utf8"));
    if (!isRecord(meta) || !isRecord(meta.inputs))
      throw new VendorError("bun build metafile did not list inputs");
    return {
      code: readFileSync(out, "utf8"),
      bundled: collectBundledPackages(meta.inputs),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function verifyOnePackageSource(
  root: string,
  pkgName: string,
  files: readonly string[],
): void {
  const script = join(ROOT, "scripts/vendored-sources.ts");
  const args = [process.execPath, script, "verify", pkgName, "--root", root];
  for (const file of files) args.push("--file", file);
  const res = Bun.spawnSync(args, {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    const detail =
      res.stderr.toString().trim() ||
      res.stdout.toString().trim() ||
      `vendored-sources verify failed for ${pkgName} (exit ${res.exitCode})`;
    throw new VendorSourceError(detail);
  }
}

function verifyBundledSources(
  root: string,
  bundled: readonly BundledPackageInput[],
  metas: readonly PackageMeta[],
): void {
  const seen = new Set<string>();
  for (let i = 0; i < bundled.length; i++) {
    const entry = bundled[i];
    const meta = metas[i];
    if (!entry || !meta) continue;
    seen.add(meta.name);
    const files = new Set(entry.files);
    files.add("package.json");
    files.add(meta.licenseFile);
    verifyOnePackageSource(
      root,
      meta.name,
      [...files].sort((a, b) => a.localeCompare(b)),
    );
  }
  for (const pinned of PINNED_PACKAGES) {
    if (!seen.has(pinned))
      throw new VendorError(`pinned package ${pinned} was not bundled`);
  }
}

function renderLicense(metas: readonly PackageMeta[]): string {
  const summary = metas
    .map((m) => `- ${m.name}@${m.version} (${m.license})`)
    .join("\n");
  const rule = "=".repeat(78);
  const sections = metas
    .map(
      (m) =>
        `${rule}\n${m.name}@${m.version} (${m.license})\n${rule}\n\n${m.licenseText}`,
    )
    .join("\n\n");
  return `Generated by \`${COMMAND}\`; do not edit.

Bundled third-party packages in lib/vendor/micromark.mjs (all MIT License):

${summary}

${sections}
`;
}

function renderDeclarations(versions: string): string {
  return `// Self-contained types for the vendored ${versions} bundle (micromark.mjs).
// Generated by \`${COMMAND}\`; do not edit.

export type Code = number | null;
export type Chunk = Code | string;

export interface Point {
  readonly line: number;
  readonly column: number;
  readonly offset: number;
  readonly _index: number;
  readonly _bufferIndex: number;
}

export interface Token {
  readonly type: string;
  readonly start: Point;
  readonly end: Point;
}

export interface TokenizeContext {
  sliceSerialize(token: Pick<Token, "start" | "end">, expandTabs?: boolean): string;
}

export type Event = readonly ["enter" | "exit", Token, TokenizeContext];

export interface Extension {
  readonly [key: string]: unknown;
}

export interface ParseOptions {
  readonly extensions?: readonly Extension[] | null | undefined;
}

export interface DocumentTokenizer {
  write(chunks: readonly Chunk[]): Event[];
}

export interface ParseContext {
  document(): DocumentTokenizer;
  text(): DocumentTokenizer;
}

export function preprocess(): (
  value: string,
  encoding?: string | null,
  end?: boolean | null,
) => Chunk[];

export function parse(options?: ParseOptions | null): ParseContext;
export function postprocess(events: Event[]): Event[];
export function gfmTable(): Extension;
export function gfmStrikethrough(): Extension;
`;
}

/** Each vendored file's name and the content a fresh build gives it. */
export function vendoredMicromark(root = ROOT): Record<string, string> {
  const pinned = PINNED_PACKAGES.map((pkg) =>
    readPackageMetaFromDir(root, `node_modules/${pkg}`, pkg),
  );
  const versions = pinned.map((p) => `${p.name}@${p.version}`).join(" + ");
  const banner = `// ${versions}, MIT License (micromark.LICENSE), bundled by \`${COMMAND}\`; do not edit.`;
  const { code, bundled } = bundleMicromark(root, banner);
  const bundledMetas = bundled.map((entry) =>
    readPackageMetaFromDir(root, entry.packageDir, entry.packageName),
  );
  verifyBundledSources(root, bundled, bundledMetas);
  return {
    "micromark.mjs": code,
    "micromark.d.mts": renderDeclarations(versions),
    "micromark.LICENSE": renderLicense(bundledMetas),
  };
}

function main(args: string[]): number {
  try {
    return vendorMain(args, ROOT, VENDOR_DIR, COMMAND, () =>
      vendoredMicromark(ROOT),
    );
  } catch (error) {
    if (error instanceof VendorSourceError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));

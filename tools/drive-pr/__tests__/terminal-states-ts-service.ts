/**
 * Shared TypeScript 7 single-file compiler service and in-process caches for
 * the drive-exits consistency checker and its mutation suites:
 * - Single-file programs are pure functions of `(basename, source)` because
 *   `buildSingleFileProgram` runs with `noResolve` and `noLib`, so memoizing
 *   by `(basename, source)` avoids rebuilding identical unchanged repository
 *   files across mutation runs. Cleared by `closeTypeScriptService`.
 * - Dynamic fixture entry modules clear `require.cache` before loading so
 *   tests that rewrite that module at a temporary path observe fresh exports.
 */
import { basename } from "node:path";
import * as ts from "typescript/unstable/ast";
import {
  API,
  type Symbol as CheckerSymbol,
  type NodeHandle,
} from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const programs = new Map<string, Promise<unknown>>();

export function cachedSingleFileProgram<T>(
  fileName: string,
  source: string,
  build: () => Promise<T>,
): Promise<T> {
  const key = `${basename(fileName)}\0${source}`;
  const existing = programs.get(key) as Promise<T> | undefined;
  if (existing !== undefined) return existing;
  const created = build().catch((error: unknown) => {
    programs.delete(key);
    throw error;
  });
  programs.set(key, created);
  return created;
}

export function clearSingleFileProgramCache(): void {
  programs.clear();
}

export function requireFreshModule(
  modulePath: string,
): Record<string, unknown> {
  try {
    delete require.cache[require.resolve(modulePath)];
  } catch {
    // Let require(modulePath) below report resolution errors as usual.
  }
  return require(modulePath) as Record<string, unknown>;
}

/**
 * A checker symbol, with its declarations already resolved to nodes of the
 * scanned file (the program holds no other file, so every declaration is
 * one). There is exactly one object per symbol, so two references to the
 * same binding compare equal with `===` and a `Set` of these deduplicates
 * by binding, never by spelling.
 */
export interface ResolvedSymbol {
  readonly declarations: readonly ts.Node[];
  readonly valueDeclaration: ts.Node | undefined;
}

/**
 * The three questions the checks ask the TypeScript checker, answered for one
 * source file: which binding an identifier reference denotes, which binding a
 * shorthand property inside a destructuring assignment writes
 * (`({ alias } = holder)`), and which declaration the `outOfBand` property of
 * an element access's object type has. `createSingleFileProgram` asks the
 * checker every one of them for every node they can be asked about before
 * any scan starts, so the scans stay plain synchronous tree walks. A
 * question about a node outside that set throws rather than answering "no
 * symbol": a scan that silently resolved nothing would pass vacuously.
 */
export interface FileChecker {
  getSymbolAtLocation(node: ts.Node): ResolvedSymbol | undefined;
  getShorthandAssignmentValueSymbol(
    node: ts.ShorthandPropertyAssignment,
  ): ResolvedSymbol | undefined;
  getOutOfBandPropertyOfType(node: ts.Expression): ResolvedSymbol | undefined;
}

/**
 * The TypeScript compiler runs as a separate server process that the
 * checker talks to; starting it costs a few hundred milliseconds, so one
 * process serves every program this module builds, over a virtual file
 * system that holds each scanned source and its tsconfig only while that
 * program is being read. Started on first use; `closeTypeScriptService`
 * stops it.
 */
interface TypeScriptService {
  readonly api: API;
  readonly writeFile: (path: string, content: string) => void;
  readonly removeFile: (path: string) => void;
}

/** Root of the virtual file system — never a real directory on disk. */
const VIRTUAL_ROOT = "/terminal-states-consistency";

let service: TypeScriptService | undefined;
let programCount = 0;
/** One build takes tens of milliseconds; a build still running after this
 * long is a wedged server, not a slow one. Two attempts at this bound fit
 * inside the suite's 30 s test timeout, so a wedged server fails over to a
 * fresh one within the test that met it instead of holding the serialized
 * queue past the timeouts of every test queued behind it. */
export const PROGRAM_BUILD_TIMEOUT_MS = 12_000;
/** Attempts per program: the first, then one on a fresh server. */
export const PROGRAM_BUILD_ATTEMPTS = 2;
/** Programs are built one at a time: each one opens and then closes its own
 * project on the shared server, and an overlapping build would read a
 * snapshot another build is still changing. */
let programQueue: Promise<unknown> = Promise.resolve();

/** A compiler-service request that outlived its deadline. */
export class ProgramBuildTimeout extends Error {}

/** Bounds one compiler-service request so a wedged server cannot hold the
 * serialized queue and its cache entry forever. */
export function withinProgramBuildDeadline<T>(
  build: Promise<T>,
  timeoutMs = PROGRAM_BUILD_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () =>
        reject(
          new ProgramBuildTimeout(
            `TypeScript program build timed out after ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    void build.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

/** Runs `build` within the deadline; when an attempt times out, `abandon`
 * drops the server it was waiting on and the next attempt starts over, up
 * to `attempts` in all. Any other failure is final. */
export async function buildWithinDeadlineRetrying<T>(
  build: () => Promise<T>,
  abandon: () => void,
  timeoutMs = PROGRAM_BUILD_TIMEOUT_MS,
  attempts = PROGRAM_BUILD_ATTEMPTS,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withinProgramBuildDeadline(build(), timeoutMs);
    } catch (error) {
      if (!(error instanceof ProgramBuildTimeout)) throw error;
      abandon();
      if (attempt >= attempts) throw error;
    }
  }
}

/** Drops the current server and stops its process, so a wedged one neither
 * serves the next build nor keeps spending the shard's CPU. */
function abandonTypeScriptService(): void {
  const wedged = service;
  service = undefined;
  void wedged?.api.close().catch(() => undefined);
}

function typeScriptService(): TypeScriptService {
  if (service === undefined) {
    const files = createVirtualFileSystem({});
    const { writeFile, removeFile } = files;
    if (writeFile === undefined || removeFile === undefined) {
      throw new Error("the virtual file system cannot add or remove files");
    }
    service = {
      api: new API({ cwd: VIRTUAL_ROOT, fs: files }),
      writeFile,
      removeFile,
    };
  }
  return service;
}

/** Stops the TypeScript server process, if one is running. A later program
 * build starts a new one. */
export async function closeTypeScriptService(): Promise<void> {
  await programQueue;
  clearSingleFileProgramCache();
  const running = service;
  service = undefined;
  await running?.api.close();
}

/**
 * Builds a one-file TypeScript program so the checks can ask the real
 * TypeScript binder "what declaration does this identifier reference denote"
 * and "what module was this name imported from", instead of re-implementing
 * name/scope resolution by hand. `noResolve` and `noLib` with a virtual file
 * system that holds only this one file mean no module is ever actually
 * loaded — module specifiers stay unresolved — but the binder still creates
 * a real symbol for every local declaration and import specifier, and the
 * checker still walks lexical scope correctly for all of them. That
 * scope-correctness is what `findConstantProvenanceMismatches` and
 * `resolveIdentifierLiteral` need to stop matching on bare identifier
 * SPELLING — which is what let a same-named decoy declaration elsewhere in
 * the file "rescue" a reverted constant, or let block-scope shadowing
 * "steal" the wrong declaration for a scope-blind name walk.
 *
 * The checker answers over a request/response channel, one round trip per
 * question, so this asks every question the scans can ask in a few batched
 * requests up front (see `FileChecker`) and resolves each symbol's
 * declaration handles back to nodes of the returned `sourceFile` — the same
 * node objects a walk of that tree visits, so a declaration found through a
 * symbol and the same node reached by walking compare equal with `===`.
 */
export function createSingleFileProgram(
  fileName: string,
  source: string,
): Promise<{ checker: FileChecker; sourceFile: ts.SourceFile }> {
  return cachedSingleFileProgram(fileName, source, () => {
    const build = programQueue.then(() =>
      buildWithinDeadlineRetrying(
        () => buildSingleFileProgram(fileName, source),
        abandonTypeScriptService,
      ),
    );
    programQueue = build.catch(() => undefined);
    // A failed build may leave the server mid-request: the next queued build
    // gets a fresh one.
    void build.catch(abandonTypeScriptService);
    return build;
  });
}

async function buildSingleFileProgram(
  fileName: string,
  source: string,
): Promise<{ checker: FileChecker; sourceFile: ts.SourceFile }> {
  const { api, writeFile, removeFile } = typeScriptService();
  programCount += 1;
  const directory = `${VIRTUAL_ROOT}/${programCount}`;
  const configPath = `${directory}/tsconfig.json`;
  const sourcePath = `${directory}/${basename(fileName)}`;
  writeFile(
    configPath,
    JSON.stringify({
      compilerOptions: {
        target: "esnext",
        module: "esnext",
        noResolve: true,
        noLib: true,
        types: [],
      },
      files: [basename(fileName)],
    }),
  );
  writeFile(sourcePath, source);
  const snapshot = await api.updateSnapshot({ openProjects: [configPath] });
  try {
    const project = snapshot.getProject(configPath);
    const sourceFile = await project?.program.getSourceFile(sourcePath);
    if (project === undefined || sourceFile === undefined) {
      throw new Error(`TypeScript did not load ${fileName} into a program`);
    }
    const { checker } = project;

    const names: ts.Node[] = [];
    const shorthands: ts.ShorthandPropertyAssignment[] = [];
    const elementAccessObjects: ts.Expression[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        names.push(node);
      } else if (ts.isShorthandPropertyAssignment(node)) {
        shorthands.push(node);
      } else if (ts.isElementAccessExpression(node)) {
        elementAccessObjects.push(node.expression);
      }
      node.forEachChild(collect);
    };
    collect(sourceFile);

    const nameSymbols = await checker.getSymbolAtLocation(names);
    const shorthandSymbols = await Promise.all(
      shorthands.map((node) => checker.getShorthandAssignmentValueSymbol(node)),
    );
    const objectTypes = await checker.getTypeAtLocation(elementAccessObjects);
    const outOfBandProperties = await Promise.all(
      objectTypes.map((type) =>
        type === undefined
          ? undefined
          : checker.getPropertyOfType(type, "outOfBand"),
      ),
    );

    const resolveHandle = async (
      handle: NodeHandle,
    ): Promise<ts.Node | undefined> => handle.resolve(project);
    const resolved = new Map<CheckerSymbol, ResolvedSymbol>();
    for (const symbol of [
      ...nameSymbols,
      ...shorthandSymbols,
      ...outOfBandProperties,
    ]) {
      if (symbol === undefined || resolved.has(symbol)) continue;
      const declarations = await Promise.all(
        symbol.declarations.map(resolveHandle),
      );
      resolved.set(symbol, {
        declarations: declarations.filter(
          (node): node is ts.Node => node !== undefined,
        ),
        valueDeclaration:
          symbol.valueDeclaration === undefined
            ? undefined
            : await resolveHandle(symbol.valueDeclaration),
      });
    }
    const table = <K extends ts.Node>(
      keys: readonly K[],
      symbols: readonly (CheckerSymbol | undefined)[],
    ): Map<ts.Node, ResolvedSymbol | undefined> =>
      new Map(
        keys.map((key, i) => {
          const symbol = symbols[i];
          return [key, symbol === undefined ? undefined : resolved.get(symbol)];
        }),
      );
    const lookup =
      (answers: Map<ts.Node, ResolvedSymbol | undefined>, question: string) =>
      (node: ts.Node): ResolvedSymbol | undefined => {
        if (!answers.has(node)) {
          throw new Error(
            `${question} was not resolved for a ${ts.SyntaxKind[node.kind]} node`,
          );
        }
        return answers.get(node);
      };
    return {
      sourceFile,
      checker: {
        getSymbolAtLocation: lookup(
          table(names, nameSymbols),
          "getSymbolAtLocation",
        ),
        getShorthandAssignmentValueSymbol: lookup(
          table(shorthands, shorthandSymbols),
          "getShorthandAssignmentValueSymbol",
        ),
        getOutOfBandPropertyOfType: lookup(
          table(elementAccessObjects, outOfBandProperties),
          "getOutOfBandPropertyOfType",
        ),
      },
    };
  } finally {
    await api.updateSnapshot({ closeProjects: [configPath] });
    await snapshot.dispose();
    removeFile(sourcePath);
    removeFile(configPath);
  }
}

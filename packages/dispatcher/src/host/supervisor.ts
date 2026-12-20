// Scope: trusted local supervisor selected from the pinned installation record.
// Measures active dispatcher, publisher, harness, and plugin executables before
// claim and again at invocation, refuses credentials and verified selections to
// any substituted binary (even same-protocol), and binds each attempt's original
// executable and selection so a mid-attempt shared-harness switch affects only
// new attempts.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import type { TrustedRoot } from "@jig/protocol/rolling-upgrade";
import {
  type VerifiedSelection,
  type VerifiedSelectionBody,
  verifyVerifiedSelection,
} from "@jig/protocol/rolling-upgrade-host";

export interface SupervisedBinaries {
  readonly dispatcherPath: string;
  readonly publisherPath?: string;
  readonly harnessPath: string;
  readonly pluginReceiptDigest?: string;
}

export interface BoundAttemptSelection {
  readonly workId: string;
  readonly attempt: number;
  readonly selection: VerifiedSelectionBody;
  /** Exact immutable executable paths pinned when this attempt was admitted. */
  readonly binaries: SupervisedBinaries;
  readonly boundAtMs: number;
}

export type SupervisorOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code:
        | "invalid-selection"
        | "selection-expired"
        | "untrusted-key"
        | "invalid-signature"
        | "binary-untrusted"
        | "binary-substituted"
        | "handshake-mismatch";
      readonly reason: string;
    };

/** Measures a regular, non-symlink executable without following symlinks and
 * refusing group/other-writable files. */
export function measureTrustedBinary(path: string): SupervisorOutcome<{
  readonly digest: string;
  readonly dev: number;
  readonly ino: number;
}> {
  try {
    const lst = lstatSync(path);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return {
        ok: false,
        code: "binary-untrusted",
        reason: `Executable ${path} must be a regular file, not a symlink.`,
      };
    }
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o022) !== 0) {
        return {
          ok: false,
          code: "binary-untrusted",
          reason: `Executable ${path} is group/other-writable or not a regular file.`,
        };
      }
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read === 0) break;
        hash.update(chunk.subarray(0, read));
      }
      return {
        ok: true,
        value: {
          digest: `sha256:${hash.digest("hex")}`,
          dev: st.dev,
          ino: st.ino,
        },
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return {
      ok: false,
      code: "binary-untrusted",
      reason: `Executable ${path} could not be read for verification.`,
    };
  }
}

function verifyMeasuredBinaries(
  selection: VerifiedSelectionBody,
  binaries: SupervisedBinaries,
): SupervisorOutcome<void> {
  const disp = measureTrustedBinary(binaries.dispatcherPath);
  if (!disp.ok) return disp;
  if (disp.value.digest !== selection.dispatcherDigest) {
    return {
      ok: false,
      code: "binary-substituted",
      reason: `Active dispatcher binary (${disp.value.digest}) does not match verified selection (${selection.dispatcherDigest}); refusing selection and credentials.`,
    };
  }
  const harn = measureTrustedBinary(binaries.harnessPath);
  if (!harn.ok) return harn;
  if (harn.value.digest !== selection.harnessDigest) {
    return {
      ok: false,
      code: "binary-substituted",
      reason: `Active harness binary (${harn.value.digest}) does not match verified selection (${selection.harnessDigest}); refusing selection and credentials.`,
    };
  }
  if (selection.publisherDigest && binaries.publisherPath) {
    const pub = measureTrustedBinary(binaries.publisherPath);
    if (!pub.ok) return pub;
    if (pub.value.digest !== selection.publisherDigest) {
      return {
        ok: false,
        code: "binary-substituted",
        reason: `Active publisher binary (${pub.value.digest}) does not match verified selection (${selection.publisherDigest}); refusing selection and credentials.`,
      };
    }
  }
  if (
    selection.pluginDigest &&
    binaries.pluginReceiptDigest !== undefined &&
    binaries.pluginReceiptDigest !== selection.pluginDigest
  ) {
    return {
      ok: false,
      code: "binary-substituted",
      reason: `Selected plugin receipt (${binaries.pluginReceiptDigest}) does not match verified selection (${selection.pluginDigest}).`,
    };
  }
  return { ok: true, value: undefined };
}

/** Trusted local supervisor guarding claim, worker invocation, and publication
 * credentials against binary substitution and mid-attempt harness switches. */
export class TrustedLocalSupervisor {
  readonly #hubRoots: readonly TrustedRoot[];
  readonly #boundAttempts = new Map<string, BoundAttemptSelection>();
  #currentSelection: VerifiedSelection | undefined;
  #currentBinaries: SupervisedBinaries | undefined;

  constructor(hubRoots: readonly TrustedRoot[]) {
    this.#hubRoots = hubRoots;
  }

  /** Updates the supervisor's active record for NEW attempts after an atomic
   * local pin switch. Already-running attempts keep their original bound
   * executable and selection until they finish. */
  setActiveInstallation(
    selection: VerifiedSelection,
    binaries: SupervisedBinaries,
  ): void {
    this.#currentSelection = selection;
    this.#currentBinaries = binaries;
  }

  /** Verifies the Hub-signed selection and measures dispatcher, publisher,
   * harness, and plugin binaries BEFORE claiming work, binding the selection
   * to the attempt. */
  admitForClaim(
    workId: string,
    attempt: number,
    nowMs: number,
  ): SupervisorOutcome<BoundAttemptSelection> {
    if (!this.#currentSelection || !this.#currentBinaries) {
      return {
        ok: false,
        code: "invalid-selection",
        reason: "Supervisor has no active verified selection.",
      };
    }
    const verified = verifyVerifiedSelection(
      this.#currentSelection,
      this.#hubRoots,
      nowMs,
    );
    if (!verified.ok) {
      return {
        ok: false,
        code: verified.code as
          | "invalid-selection"
          | "selection-expired"
          | "untrusted-key"
          | "invalid-signature",
        reason: verified.reason,
      };
    }
    const measured = verifyMeasuredBinaries(
      verified.value,
      this.#currentBinaries,
    );
    if (!measured.ok) return measured;
    const bound: BoundAttemptSelection = {
      workId,
      attempt,
      selection: verified.value,
      binaries: { ...this.#currentBinaries },
      boundAtMs: nowMs,
    };
    this.#boundAttempts.set(`${workId}:${attempt}`, bound);
    return { ok: true, value: bound };
  }

  /** Re-measures the attempt's bound binaries immediately at invocation or
   * publication, refusing credentials if any binary was substituted after claim
   * (even by a same-protocol binary) or if the selection expired. */
  verifyAtInvocation(
    workId: string,
    attempt: number,
    nowMs: number,
  ): SupervisorOutcome<BoundAttemptSelection> {
    const bound = this.#boundAttempts.get(`${workId}:${attempt}`);
    if (!bound) {
      return {
        ok: false,
        code: "invalid-selection",
        reason: `No verified selection bound to ${workId}#${attempt}.`,
      };
    }
    if (nowMs >= bound.selection.expiresAtMs) {
      return {
        ok: false,
        code: "selection-expired",
        reason: `Verified selection for ${workId}#${attempt} expired; refresh via host.hello.`,
      };
    }
    const measured = verifyMeasuredBinaries(bound.selection, bound.binaries);
    if (!measured.ok) return measured;
    return { ok: true, value: bound };
  }

  /** Validates `harness.handshake` (`OP-WORK-01`) reply against the attempt's
   * bound selection, requiring matching harness digest, readiness, and workflow. */
  verifyHandshakeReply(
    bound: BoundAttemptSelection,
    reply: {
      readonly harnessDigest: string;
      readonly ready: boolean;
      readonly supportedWorkflows: readonly string[];
    },
    requiredWorkflow: string,
  ): SupervisorOutcome<void> {
    if (reply.harnessDigest !== bound.selection.harnessDigest) {
      return {
        ok: false,
        code: "handshake-mismatch",
        reason: `Harness handshake digest ${reply.harnessDigest} disagrees with bound selection ${bound.selection.harnessDigest}.`,
      };
    }
    if (!reply.ready) {
      return {
        ok: false,
        code: "handshake-mismatch",
        reason: "Harness reported ready=false during handshake.",
      };
    }
    if (!reply.supportedWorkflows.includes(requiredWorkflow)) {
      return {
        ok: false,
        code: "handshake-mismatch",
        reason: `Harness does not support required workflow ${requiredWorkflow}.`,
      };
    }
    return { ok: true, value: undefined };
  }

  /** Releases the bound attempt record once the attempt ends. */
  releaseAttempt(workId: string, attempt: number): void {
    this.#boundAttempts.delete(`${workId}:${attempt}`);
  }

  /** Returns the currently bound selection for an in-flight attempt (for inspection/tests). */
  boundAttempt(
    workId: string,
    attempt: number,
  ): BoundAttemptSelection | undefined {
    return this.#boundAttempts.get(`${workId}:${attempt}`);
  }
}

// How the grant revisions storage holds stand for the model's. The model
// numbers only issued grants; storage numbers a revocation too, so the two
// drift apart once a grant is revoked.

import { ReplayCaseError } from "./cases.ts";
import type { Revision } from "./compare.ts";

interface HostGrants {
  /** The newest revision recorded in storage, issued or revoking. */
  stored: number;
  /** The newest revision the model has issued. */
  issued: number;
  /** The stored revision now enabled, or none after a revocation. */
  enabled: number | undefined;
  toStorage: Map<number, number>;
  toModel: Map<number, number>;
}

/** Storage revisions far above any the replay records. */
const UNISSUED = 1000;

export class GrantLedger {
  private readonly hosts = new Map<number, HostGrants>();

  knows(host: number) {
    return this.hosts.has(host);
  }

  /** The stored revision enabled for a host now. */
  enabled(host: number): number | undefined {
    return this.hosts.get(host)?.enabled;
  }

  /** The revision the next grant change is stored under. */
  next(host: number): number {
    return (this.hosts.get(host)?.stored ?? 0) + 1;
  }

  /** A host's first grant, stored under the model's own number. */
  opened(host: number, issued: number, enabled: boolean) {
    this.hosts.set(host, {
      stored: issued,
      issued,
      enabled: enabled ? issued : undefined,
      toStorage: new Map([[issued, issued]]),
      toModel: new Map([[issued, issued]]),
    });
  }

  issued(host: number, stored: number) {
    const grants = this.hosts.get(host);
    if (!grants)
      throw new ReplayCaseError(`Host ${host} has no grant to follow`);
    grants.stored = stored;
    grants.enabled = stored;
    grants.issued += 1;
    grants.toStorage.set(grants.issued, stored);
    grants.toModel.set(stored, grants.issued);
  }

  revoked(host: number, stored: number) {
    const grants = this.hosts.get(host);
    if (!grants)
      throw new ReplayCaseError(`Host ${host} has no grant to follow`);
    grants.stored = stored;
    grants.enabled = undefined;
  }

  /** The stored revision a model revision stands for; one the model never
      issued maps to a number no grant carries. */
  toStorage(host: number, model: number): number {
    return this.hosts.get(host)?.toStorage.get(model) ?? UNISSUED + model;
  }

  /** The model revision a stored one stands for. A stored revision the model
      never issued reads as text, which equals neither a model revision nor
      "no grant". */
  toModel(host: number, stored: number): Revision {
    return (
      this.hosts.get(host)?.toModel.get(stored) ??
      `stored revision ${stored} stands for no model revision`
    );
  }
}

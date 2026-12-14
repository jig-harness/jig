/** The host's private release state has a new identity whenever it is created. */
export const OWNER_EPOCH = /^[0-9a-f]{32}$/;

export interface OwnerReleaseProof {
  readonly repository: string;
  readonly generation: number;
  readonly expiresAt: number;
  readonly host: string;
  readonly machineId: string;
  readonly fingerprint: string;
  readonly epoch: string;
  readonly credentialHash: string;
  readonly watchHash: string;
}

export const ownerReleaseMessage = (body: string): string =>
  `jig-owner-release-v1.${body}`;

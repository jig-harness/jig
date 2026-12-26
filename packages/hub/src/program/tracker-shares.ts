// Scope: how one tracker's hourly allowance is divided, so that polling,
// deliveries and offers each keep a part that background reads cannot use.
import type { OutboundGrant } from "../storage/index.ts";

type WindowParent = NonNullable<OutboundGrant["parent"]>;

export interface TrackerShares {
  readonly limit: number;
  readonly background: number;
  readonly delivery: number;
  readonly polling: number;
  readonly offers: number;
}

interface TrackerAccess {
  readonly callsPerHour: number;
  readonly webhookSecretFiles: readonly string[];
  readonly pickupLabel?: string;
}

export interface TrackerKeys {
  readonly all: string;
  readonly background: string;
  readonly delivery: string;
  readonly polling: string;
}

export function trackerShares(tracker: TrackerAccess | undefined) {
  const limit = tracker?.callsPerHour ?? 0;
  if (limit < 3)
    return { limit, background: limit, delivery: 0, polling: 0, offers: 0 };
  const tenth = Math.max(1, Math.floor(limit / 10));
  const delivery = tracker?.webhookSecretFiles.length ? tenth : 0;
  const offers = tracker?.pickupLabel ? tenth : 0;
  const polling = Math.min(
    limit - delivery - offers - 1,
    Math.max(1, Math.floor(limit / 5)),
  );
  return {
    limit,
    background: limit - delivery - offers - polling,
    delivery,
    polling,
    offers,
  };
}

/** The limits of a tracker's keys, and the key each part draws from. */
export function trackerBudget(
  keys: TrackerKeys,
  { limit, background, delivery, polling, offers }: TrackerShares,
) {
  const parent: WindowParent = { key: keys.all, limit };
  const reserved = delivery + offers;
  const shared: WindowParent = reserved
    ? { ...parent, reserve: { key: keys.delivery, limit: reserved } }
    : parent;
  return {
    parents: [
      [keys.background, shared],
      [keys.delivery, parent],
      [keys.polling, shared],
    ] as const,
    perHour: {
      [keys.all]: limit,
      [keys.background]: background,
      [keys.delivery]: delivery,
      [keys.polling]: polling,
    },
  };
}

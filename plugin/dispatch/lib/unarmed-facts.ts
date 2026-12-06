/** The launch facts for an initial arm, optionally bound to one operator request. */
export const UNARMED_FACTS = "no ledger, head ";
const REQUEST = ", rearm request ";

export function unarmedFacts(head: string, request?: number): string {
  const facts = `${UNARMED_FACTS}${head}`;
  return request === undefined ? facts : `${facts}${REQUEST}${request}`;
}

/** Strip only the request suffix, so each head still has one ordinary arm allowance. */
export function unarmedHeadFacts(facts: string): string {
  return facts.split(REQUEST, 1)[0] ?? facts;
}

export function initialArmRequest(facts: string | null | undefined): boolean {
  return facts?.startsWith(UNARMED_FACTS) === true && facts.includes(REQUEST);
}

export function matchesUnarmedFacts(
  previous: string | null,
  current: string,
): boolean {
  return (
    previous !== null &&
    (initialArmRequest(current)
      ? previous === current
      : unarmedHeadFacts(previous) === current)
  );
}

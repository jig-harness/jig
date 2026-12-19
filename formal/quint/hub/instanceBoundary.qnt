// Instance boundaries: a read or effect stays inside the instance that
// authenticated it and inside its current grant. Two isolated instances hold
// the same local caller and work identifiers, so an answer cache keyed only
// by caller and work identifier would serve one instance's answer to the other.
module hubInstanceBoundary {
  type Answer = { scope: str, origin: str }
  type Delivery = { reader: str, origin: str, authorized: bool }
  type Effect = { actor: str, target: str, authorized: bool }
  type State = {
    cache: Set[Answer],
    delivered: Set[Delivery],
    effects: Set[Effect],   // representative effects, each with its target instance
    grantA: bool,
    grantB: bool,
    crossed: bool,
    survivorRead: bool,     // b read its own answer after a's grant was revoked
  }

  val instances = Set("a", "b")

  var s: State

  action init = s' = {
    cache: Set(),
    delivered: Set(),
    effects: Set(),
    grantA: true,
    grantB: true,
    crossed: false,
    survivorRead: false,
  }

  def granted(i: str): bool = if (i == "a") s.grantA else s.grantB

  // An instance computes the answer for the shared local identifiers and
  // stores it. The safe key names the instance; the faulty key does not.
  action compute(scoped: bool): bool = {
    nondet i = instances.oneOf()
    all {
      granted(i),
      s' = { ...s, cache: s.cache.union(Set({ scope: if (scoped) i else "shared", origin: i })) },
    }
  }

  // An instance reads an answer through its own key and only under its current
  // grant. The delivery records the instance that computed the answer and
  // whether the grant was current, so any crossing is visible. The faulty form
  // skips the grant check and serves a revoked instance its cached answer.
  action read(scoped: bool, checkGrant: bool): bool = {
    nondet i = instances.oneOf()
    nondet e = s.cache.filter(c => c.scope == (if (scoped) i else "shared")).oneOf()
    all {
      checkGrant.implies(granted(i)),
      s' = {
        ...s,
        delivered: s.delivered.union(Set({ reader: i, origin: e.origin, authorized: granted(i) })),
        crossed: s.crossed or e.origin != i,
        survivorRead: s.survivorRead or (i == "b" and e.origin == "b" and not(s.grantA)),
      },
    }
  }

  // A representative effect (an admitted action on work) lands only in the
  // authenticated instance and only under its current grant. The faulty forms
  // pick the target instance freely or skip the grant check.
  action effect(scoped: bool, checkGrant: bool): bool = {
    nondet i = instances.oneOf()
    nondet t = instances.oneOf()
    all {
      checkGrant.implies(granted(i)),
      s' = {
        ...s,
        effects: s.effects.union(Set({ actor: i, target: if (scoped) i else t, authorized: granted(i) })),
      },
    }
  }

  // Revoking one instance's grant must leave the other instance unaffected.
  action revoke = any {
    all { s.grantA, s' = { ...s, grantA: false } },
    all { s.grantB, s' = { ...s, grantB: false } },
  }

  action step = any { compute(true), read(true, true), effect(true, true), revoke }
  action sharedCache = any { compute(false), read(false, true), effect(true, true), revoke }
  action readAfterRevoke = any { compute(true), read(true, false), effect(true, true), revoke }
  action effectOutsideInstance = any { compute(true), read(true, true), effect(false, true), revoke }
  action effectAfterRevoke = any { compute(true), read(true, true), effect(true, false), revoke }

  val noCrossInstance =
    not(s.crossed) and
    s.delivered.forall(d => d.reader == d.origin and d.authorized) and
    s.effects.forall(e => e.actor == e.target and e.authorized)

  // Useful completion: instance a applied an effect to itself and read its own
  // answer, then its grant was revoked, and instance b still read its own
  // answer afterwards. The effect keeps the effect invariant from holding
  // vacuously on the safe path.
  val completed =
    s.effects.contains({ actor: "a", target: "a", authorized: true }) and
    s.delivered.contains({ reader: "a", origin: "a", authorized: true }) and
    s.survivorRead and
    not(s.grantA) and s.grantB
  val notCompleted = not(completed)
}

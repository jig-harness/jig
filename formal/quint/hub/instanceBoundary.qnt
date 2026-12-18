// Instance boundaries: a read or effect stays inside the instance that
// authenticated it and inside its current grant. Two isolated instances hold
// the same local caller and work identifiers, so an answer cache keyed only
// by caller and work identifier would serve one instance's answer to the other.
module hubInstanceBoundary {
  type Answer = { scope: str, origin: str }
  type Delivery = { reader: str, origin: str }
  type State = {
    cache: Set[Answer],
    delivered: Set[Delivery],
    grantA: bool,
    grantB: bool,
    crossed: bool,
  }

  val instances = Set("a", "b")

  var s: State

  action init = s' = {
    cache: Set(),
    delivered: Set(),
    grantA: true,
    grantB: true,
    crossed: false,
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

  // An instance reads an answer through its own key. The delivery is recorded
  // with the instance that computed it, so any crossing is visible.
  action read(scoped: bool): bool = {
    nondet i = instances.oneOf()
    nondet e = s.cache.filter(c => c.scope == (if (scoped) i else "shared")).oneOf()
    all {
      granted(i),
      s' = {
        ...s,
        delivered: s.delivered.union(Set({ reader: i, origin: e.origin })),
        crossed: s.crossed or e.origin != i,
      },
    }
  }

  // Revoking one instance's grant must leave the other instance unaffected.
  action revoke = any {
    all { s.grantA, s' = { ...s, grantA: false } },
    all { s.grantB, s' = { ...s, grantB: false } },
  }

  action step = any { compute(true), read(true), revoke }
  action sharedCache = any { compute(false), read(false), revoke }

  val noCrossInstance = not(s.crossed) and s.delivered.forall(d => d.reader == d.origin)

  // Useful completion: each instance read its own answer and the instance
  // whose grant was revoked first no longer reads while the other still does.
  val completed =
    s.delivered.contains({ reader: "a", origin: "a" }) and
    s.delivered.contains({ reader: "b", origin: "b" }) and
    not(s.grantA) and s.grantB
  val notCompleted = not(completed)
}

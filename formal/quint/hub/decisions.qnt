// Decisions: an answer applies only to the occurrence it was given for, and an
// answer racing the expiry of that occurrence yields at most one terminal
// outcome. The same question can be asked again as a later occurrence.
module hubDecisions {
  type Terminal = { occurrence: int, kind: str }
  type Answer = { occurrence: int }
  type State = {
    occurrence: int,        // occurrence currently open
    open: bool,
    answers: Set[Answer],   // answers received, each for the occurrence it saw
    terminals: Set[Terminal],
    misapplied: bool,
  }

  var s: State

  action init = s' = {
    occurrence: 1, open: true, answers: Set(), terminals: Set(), misapplied: false,
  }

  // A person answers the occurrence they were shown.
  action receive = {
    nondet o = Set(1, 2).oneOf()
    all {
      o <= s.occurrence,
      s' = { ...s, answers: s.answers.union(Set({ occurrence: o })) },
    }
  }

  // The safe form applies an answer to its own open occurrence. The faulty form
  // applies any answer to whichever occurrence is open.
  action apply(matchOccurrence: bool): bool = {
    nondet a = s.answers.oneOf()
    all {
      s.open,
      matchOccurrence.implies(a.occurrence == s.occurrence),
      s' = {
        ...s,
        open: false,
        terminals: s.terminals.union(Set({ occurrence: s.occurrence, kind: "answered" })),
        misapplied: s.misapplied or a.occurrence != s.occurrence,
      },
    }
  }

  action expire = all {
    s.open,
    s' = { ...s, open: false, terminals: s.terminals.union(Set({ occurrence: s.occurrence, kind: "expired" })) },
  }

  // An answer that raced expiry. The safe form finds the occurrence closed and
  // records nothing; the faulty form records a second terminal outcome.
  action lateAnswer(recordWhenClosed: bool): bool = all {
    not(s.open),
    s.answers.exists(a => a.occurrence == s.occurrence),
    recordWhenClosed,
    s' = { ...s, terminals: s.terminals.union(Set({ occurrence: s.occurrence, kind: "answered" })) },
  }

  action ask = all {
    not(s.open), s.occurrence < 2,
    s' = { ...s, occurrence: s.occurrence + 1, open: true },
  }

  action rest = any { receive, expire, ask }
  action step = any { rest, apply(true) }
  action reuseAnswer = any { rest, apply(false) }
  action answerAfterExpiry = any { rest, apply(true), lateAnswer(true) }

  val oneTerminalPerOccurrence = Set(1, 2).forall(o => s.terminals.filter(t => t.occurrence == o).size() <= 1)
  val answerAppliesToOwnOccurrence = not(s.misapplied)
  val safe = oneTerminalPerOccurrence and answerAppliesToOwnOccurrence

  // Useful completion: the first occurrence expired, the question was asked
  // again and its own answer applied to the second occurrence.
  val completed =
    s.terminals.contains({ occurrence: 1, kind: "expired" }) and
    s.terminals.contains({ occurrence: 2, kind: "answered" })
  val notCompleted = not(completed)
}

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
    terminals: List[Terminal], // every terminal write, repeats included
    refusals: int,          // late answers against a closed occurrence that were refused
    misapplied: bool,
  }

  var s: State

  action init = s' = {
    occurrence: 1, open: true, answers: Set(), terminals: List(), refusals: 0, misapplied: false,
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
        terminals: s.terminals.append({ occurrence: s.occurrence, kind: "answered" }),
        misapplied: s.misapplied or a.occurrence != s.occurrence,
      },
    }
  }

  action expire = all {
    s.open,
    s' = { ...s, open: false, terminals: s.terminals.append({ occurrence: s.occurrence, kind: "expired" }) },
  }

  // An answer that raced expiry. The safe form finds the occurrence closed,
  // refuses it and writes no terminal outcome; the faulty form writes a second
  // terminal outcome. The refusal count makes the safe outcome observable.
  action lateAnswer(recordWhenClosed: bool): bool = all {
    not(s.open),
    s.answers.exists(a => a.occurrence == s.occurrence),
    s.refusals < 1,
    s' = if (recordWhenClosed)
      { ...s, terminals: s.terminals.append({ occurrence: s.occurrence, kind: "answered" }) }
    else
      { ...s, refusals: s.refusals + 1 },
  }

  action ask = all {
    not(s.open), s.occurrence < 2,
    s' = { ...s, occurrence: s.occurrence + 1, open: true },
  }

  action rest = any { receive, expire, ask }
  action step = any { rest, apply(true), lateAnswer(false) }
  action reuseAnswer = any { rest, apply(false), lateAnswer(false) }
  action answerAfterExpiry = any { rest, apply(true), lateAnswer(true) }

  def terminalsOf(o: int): int = s.terminals.indices().filter(i => s.terminals[i].occurrence == o).size()
  val oneTerminalPerOccurrence = Set(1, 2).forall(o => terminalsOf(o) <= 1)
  val answerAppliesToOwnOccurrence = not(s.misapplied)
  val safe = oneTerminalPerOccurrence and answerAppliesToOwnOccurrence

  // Useful completion: the first occurrence expired, an answer that raced the
  // expiry was refused, the question was asked again and its own answer applied
  // to the second occurrence.
  val completed =
    s.refusals == 1 and
    s.terminals.indices().exists(i => s.terminals[i] == { occurrence: 1, kind: "expired" }) and
    s.terminals.indices().exists(i => s.terminals[i] == { occurrence: 2, kind: "answered" })
  val notCompleted = not(completed)
}

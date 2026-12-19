// Scheduling: an evaluation reads the source generation when it starts. A
// slower, older evaluation must neither publish eligibility nor clear the
// pending mark that a newer generation set. The faulty form checks the
// generation only when it clears the pending mark.
module hubScheduling {
  type State = {
    generation: int,   // newest source generation the hub has recorded
    pending: bool,     // a newer generation still needs evaluation
    published: int,    // generation of the eligibility currently visible
    first: int,        // generation read by the first evaluator, 0 = idle
    second: int,       // generation read by the second evaluator, 0 = idle
    stalePublished: bool,
    overlapped: bool,  // a change arrived while an evaluation was running
  }

  var s: State

  action init = s' = {
    generation: 1, pending: true, published: 0, first: 0, second: 0,
    stalePublished: false, overlapped: false,
  }

  // A source change arrives: the generation moves and evaluation is owed.
  action change = all {
    s.generation < 3,
    s' = {
      ...s,
      generation: s.generation + 1,
      pending: true,
      overlapped: s.overlapped or s.first != 0 or s.second != 0,
    },
  }

  action startFirst = all {
    s.first == 0,
    s' = { ...s, first: s.generation },
  }
  action startSecond = all {
    s.second == 0,
    s' = { ...s, second: s.generation },
  }

  def publishWith(gen: int): State = {
    ...s,
    published: gen,
    pending: if (gen == s.generation) false else s.pending,
    stalePublished: s.stalePublished or gen < s.generation,
  }

  // The safe form publishes only the current generation. The faulty form
  // publishes whatever generation the evaluator read.
  action publishFirst(checkGeneration: bool): bool = all {
    s.first != 0,
    checkGeneration.implies(s.first == s.generation),
    s' = { ...publishWith(s.first), first: 0 },
  }
  action publishSecond(checkGeneration: bool): bool = all {
    s.second != 0,
    checkGeneration.implies(s.second == s.generation),
    s' = { ...publishWith(s.second), second: 0 },
  }

  // An evaluator that finds its generation superseded discards its result.
  action discardFirst = all {
    s.first != 0, s.first != s.generation,
    s' = { ...s, first: 0 },
  }
  action discardSecond = all {
    s.second != 0, s.second != s.generation,
    s' = { ...s, second: 0 },
  }

  action rest = any { change, startFirst, startSecond, discardFirst, discardSecond }
  action step = any { rest, publishFirst(true), publishSecond(true) }
  action clearOnly = any { rest, publishFirst(false), publishSecond(false) }

  val noStalePublication = not(s.stalePublished)
  // Nothing is left pending unless the visible eligibility is the current one.
  val settledMeansCurrent = s.pending or s.published == s.generation
  val safe = noStalePublication and settledMeansCurrent

  // Useful completion: a change arrived during an evaluation and the current
  // generation became visible and settled.
  val completed = s.overlapped and s.generation == 2 and s.published == 2 and not(s.pending)
  val notCompleted = not(completed)
}

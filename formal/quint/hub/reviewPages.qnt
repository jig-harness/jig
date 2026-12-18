// Review pages: a review whose findings span several pages launches one page
// per reservation. Each launch is admitted at reservation and again at
// consumption against the hub's frozen inventory: no page twice, none skipped,
// none under a changed digest, and a proposal only after recorded results
// cover the whole inventory.
module hubReviewPages {
  type State = {
    reserved: Set[int],
    consumed: Set[int],
    results: Set[int],      // pages with a recorded result
    proposal: bool,         // the review proposal was admitted
    replayed: bool,
    skipped: bool,
    changedDigest: bool,
    partialProposal: bool,
  }

  val pages = Set(1, 2)

  var s: State

  action init = s' = {
    reserved: Set(), consumed: Set(), results: Set(), proposal: false,
    replayed: false, skipped: false, changedDigest: false, partialProposal: false,
  }

  // Reservation checks the page boundary and assignment digest against the
  // frozen inventory. A page whose digest differs is the faulty substitution.
  action reserve(checkDigest: bool): bool = {
    nondet p = pages.oneOf()
    nondet sameDigest = Set(true, false).oneOf()
    all {
      not(s.reserved.contains(p)),
      checkDigest.implies(sameDigest),
      s' = {
        ...s,
        reserved: s.reserved.union(Set(p)),
        changedDigest: s.changedDigest or not(sameDigest),
      },
    }
  }

  // Consumption admits the launch once, and only after the previous page has a
  // recorded result. The faulty forms replay a page or skip ahead.
  action consume(oncePerPage: bool, inOrder: bool): bool = {
    nondet p = s.reserved.oneOf()
    all {
      oncePerPage.implies(not(s.consumed.contains(p))),
      inOrder.implies(p == 1 or s.results.contains(p - 1)),
      s' = {
        ...s,
        consumed: s.consumed.union(Set(p)),
        replayed: s.replayed or s.consumed.contains(p),
        skipped: s.skipped or (p > 1 and not(s.results.contains(p - 1))),
      },
    }
  }

  // The launch exits and records its page result. A page launch that exited
  // without a result records nothing.
  action recordResult = {
    nondet p = s.consumed.oneOf()
    all {
      not(s.results.contains(p)),
      s' = { ...s, results: s.results.union(Set(p)) },
    }
  }

  // The proposal is admitted only when results cover every page. The faulty
  // form admits it on any recorded result.
  action admitProposal(requireAllPages: bool): bool = all {
    not(s.proposal),
    s.results.size() > 0,
    requireAllPages.implies(s.results == pages),
    s' = { ...s, proposal: true, partialProposal: s.partialProposal or s.results != pages },
  }

  // Once the review settled, the model may idle: a deadlock is a failed check.
  action idle = s' = s
  action rest = any { recordResult, idle }
  action step = any { rest, reserve(true), consume(true, true), admitProposal(true) }
  action replayPage = any { rest, reserve(true), consume(false, true), admitProposal(true) }
  action skipPage = any { rest, reserve(true), consume(true, false), admitProposal(true) }
  action substitutedDigest = any { rest, reserve(false), consume(true, true), admitProposal(true) }
  action partialProposalStep = any { rest, reserve(true), consume(true, true), admitProposal(false) }

  val noReplayedPage = not(s.replayed)
  val noSkippedPage = not(s.skipped)
  val noChangedDigest = not(s.changedDigest)
  val noPartialProposal = not(s.partialProposal)
  val safe = noReplayedPage and noSkippedPage and noChangedDigest and noPartialProposal

  val completed = s.proposal and s.results == pages
  val notCompleted = not(completed)
}

### Fixed

- A host dispatcher that is paused while it checks an offer keeps the offer
  open and claims it after `resume`, if it still stands.

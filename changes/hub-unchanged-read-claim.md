### Fixed

- A Hub that starts reads its open issues again. Until the work partition carried that read over, the host's feed left out an offer that rested on the issue, and the host's claim of it was refused as `stale-revision`, even when the read stated the same facts. The offer and its claim now stand on the read as soon as it states the same facts; a read that changed the issue still withholds the offer and refuses the claim.

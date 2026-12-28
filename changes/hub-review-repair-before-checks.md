### Changed

- The Hub starts the repair round for a finished review at once instead of after the head's required checks. It applies where the repository names its reviewer (`review.reviewer_app` or `review.reviewer_check_pattern`). Checks that have failed by the claim go into the same round. One that fails later gets a round of its own, so a pull request can need one round more.

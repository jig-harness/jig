### Fixed

- A fresh usage reading that shows room in a runner's quota windows can end the wait learned from a usage-limit refusal. When usage is unavailable, stop the dispatcher and run `dispatcher clear-limit --config PATH --runner NAME` with its sign-in settings. Start it again after the command succeeds. Runners that share the same sign-in and quota group share the learned wait.

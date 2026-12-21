### Added

- A hosted dispatcher can limit the memory and the number of processes and
  threads of each agent with `agentLimits` in the host's configuration. It is off
  until you set it. At the memory limit the kernel ends the agent's largest
  process, and an attempt that fails at a limit names it.
  **Consumer action:** optional at machine. Update the dispatcher and harness
  together, then set `agentLimits` and restart the dispatcher.

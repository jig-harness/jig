---
release:
  hub: patch
---

### Fixed

- A Hub that a full disk or another failed write has paused goes on by itself
  once there is room again. It proves that a start would succeed, ends, and its
  service manager starts it. Until now it stayed paused until somebody restarted
  it. While a person has to act, also when a fault lasts more than an hour, the dashboard's Health and one Inbox card say
  since when the Hub is paused, why and what to do. A dispatcher that meets a
  paused Hub says so, and no longer that another key signed the reply
  ([when the Hub pauses](../packages/hub/README.md#when-the-hub-pauses)).
  **Consumer action:** advised at machine. Run the Hub under a service manager
  that starts it again after a failure, such as systemd with
  `Restart=on-failure`.

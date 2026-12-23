### Fixed

- The Hub shares pull-opening reads across a batch of Web Push changes, so several changed pull requests cost one lookup per repository; a device that subscribes before a later transition still receives the notification and records the later serial.

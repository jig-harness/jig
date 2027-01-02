---
release:
  hub: patch
---

### Fixed

- A repair round that failed now shows in Work the reason its machine gave,
  such as the publisher's refusal or the harness's own sentence, cleaned and
  cut to one line of 512 characters, to viewers who may see that machine. A
  round that gave no reason says so in a plain sentence, and Work never shows
  the reason of an earlier round. Before, a failed round read only "ended:
  failed".

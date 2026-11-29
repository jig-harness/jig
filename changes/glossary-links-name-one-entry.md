---
release: patch
---

### Fixed

- Short glossary links that opened the wrong entry now open the one they
  mean. On the features page the launcher's *provider* opens
  *Workspace provider*, not *Provider account*, and on the features and
  factory pages configuration read in *layers* opens *Configuration layer*.
  In the plugin's protocol pages a *drive* opens *PR drive loop* and its
  *ledger* opens *Drive ledger*; in the resolve-conflicts skill *replays*
  opens *Merge replay*; in the M7 and M13 module READMEs *rounds* opens
  *Review round*. Each used to open the first glossary entry whose name
  began or ended with the word. Every other short glossary link that more
  than one entry's name matched now names its entry too, and the site's
  build refuses a new one, naming the page and the entries, so a new
  glossary entry cannot re-point it.

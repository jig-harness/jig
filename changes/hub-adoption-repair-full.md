### Fixed

- The Hub's log now names every listed-author pull request that waits because
  all three repair places are held, with `hub.repair-full`, the waiting pull as
  `workId` and each holder as `holder`. A repeated look with the same holders
  and waiting pulls logs nothing more, and a new waiting pull request or a
  changed holder set is logged again.

### Fixed

- The audit's configuration check no longer reports a misspelt key of the
  `dispatch` section as a dispatcher setting that is read and checked. It
  reports the key as unknown, as the schema does, and lists only the declared
  dispatcher settings the file gives a value, which it leaves unchecked.

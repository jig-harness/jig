### Fixed

- The decision sheet's inline script now builds its pick tray, top-bar pick slots and call-index pick chips from DOM nodes and `textContent` instead of `innerHTML`, so hosted sheets run without violations under a `require-trusted-types-for 'script'` Content Security Policy.

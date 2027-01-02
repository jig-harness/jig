// Scope: the dispatcher of the releases that the host tests install. What `jig`
// asks an installed dispatcher is answered by the real program; its loop is the
// host tests' own (dispatcher-host-program.ts).
const [command] = process.argv.slice(2);
if (command === undefined || command === "waiting")
  await import("../../packages/dispatcher/src/main.ts");
else await import("./dispatcher-host-program.ts");
export {};

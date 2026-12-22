// Scope: a malformed file inside a verification scan: an index or git
// object whose bytes do not fit its format. The scan catches it and turns it
// into the refusal for that file, never a defect of the harness.
export class Malformed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Malformed";
  }
}

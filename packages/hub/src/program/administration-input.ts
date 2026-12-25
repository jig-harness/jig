// Scope: what the administration socket accepts as a command's fields.
export class InvalidCommand extends Error {}

/** A command the Hub understood and will not do now, and why. */
export class RefusedCommand extends Error {
  readonly code: string;

  constructor(code: string, reason: string) {
    super(reason);
    this.code = code;
  }
}

export type Input = Readonly<Record<string, unknown>>;

export function text(input: Input, field: string): string {
  const value = input[field];
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    value.includes("\0") ||
    !value.isWellFormed()
  )
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

export function integer(input: Input, field: string, maximum: number): number {
  const value = input[field];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maximum
  )
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

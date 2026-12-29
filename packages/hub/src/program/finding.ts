// Scope: what `doctor` finds, as a line for a terminal. The installer's own
// doctor prints such a line too, from a clone in which nothing is generated yet,
// so this file imports nothing.

/** Text for a terminal. Another machine chose some of the names in it, so every
 * character that could steer or disguise what the terminal shows is escaped. */
export const printable = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) =>
        `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );

export interface Finding {
  /** A `fail` keeps people from signing in, or from what their groups give. */
  readonly level: "ok" | "warn" | "fail";
  readonly check:
    | "settings"
    | "redirect"
    | "secret"
    | "provider"
    | "hub"
    | "issuer"
    | "front"
    | "people"
    | "groups"
    | "teams"
    | "host name"
    | "jira";
  readonly text: string;
}

/** One finding as a line for a terminal. */
export const findingLine = ({ level, check, text }: Finding) =>
  printable(`${level.padEnd(4)} ${check}: ${text}`);

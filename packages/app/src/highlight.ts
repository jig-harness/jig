// Scope: code in the colours of its language, as elements around its own
// characters. Code in a language nobody named or knows stays plain.
import { tokenize } from "@tanstack/highlight";
import { h } from "./dom.ts";

export function highlighted(
  code: string,
  lang?: string,
): (HTMLElement | string)[] {
  const { tokens } = tokenize(code, lang ? { lang } : {});
  if (tokens.map(({ value }) => value).join("") !== code) return [code];
  return tokens.map(({ className, value }) =>
    className ? h("span", `th-${className}`, value) : value,
  );
}

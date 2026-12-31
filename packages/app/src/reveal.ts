// Scope: hidden characters made visible, for text that agents and people write.
// It needs no browser, so the Hub's tests can read the words of a card.

/** Preserve line breaks, indentation and whole emoji, whose own parts are such
 * characters, while making hidden characters visible. */
export const revealProse = (text: string) =>
  text.replace(
    /(\p{RGI_Emoji})|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gv,
    (char, emoji?: string) =>
      emoji || char === "\n" || char === "\t"
        ? char
        : `‹U+${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}›`,
  );

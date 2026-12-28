/** Escapes text for an HTML element or a double-quoted HTML attribute. */
export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

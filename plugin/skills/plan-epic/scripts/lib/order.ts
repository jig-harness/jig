/** Ascending code-unit order: the stable, locale-free order every rendered list uses. */
export function byCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** An epic's children, or none, unsent, for a `childless` census. */
export function childrenUnless<T>(
  childless: boolean | undefined,
  read: () => Promise<T[]>,
): Promise<T[]> {
  return childless === true ? Promise.resolve([]) : read();
}

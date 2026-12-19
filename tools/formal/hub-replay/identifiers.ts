// How a storage replay names the model's small numbers.

export const hostIdOf = (host: number) => String(host).repeat(32);
/** The number a stored identifier names; NaN, which equals no number, for text
    that is not one. */
export const unhex = (id: string) =>
  /^[0-9a-f]{32}$/.test(id) ? Number.parseInt(id, 16) : Number.NaN;
export const hex = (n: number) => n.toString(16).padStart(32, "0");

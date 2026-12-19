// How a storage replay names the model's small numbers.

export const hostIdOf = (host: number) => String(host).repeat(32);
/** The number a stored identifier names. */
export const unhex = (id: string) => Number.parseInt(id, 16);
export const hex = (n: number) => n.toString(16).padStart(32, "0");

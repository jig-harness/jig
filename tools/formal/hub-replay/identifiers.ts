// How a storage replay names the model's small numbers.

export const hostIdOf = (host: number) => String(host).repeat(32);
export const hex = (n: number) => n.toString(16).padStart(32, "0");

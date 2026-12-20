// How a storage replay names the model's small numbers, and how a stored name is
// read back. A name the replay never gives reads as NaN, which equals no number.

export const hostIdOf = (host: number) => String(host).repeat(32);
export const hostOf = (hostId: string) => {
  const host = Number(hostId[0]);
  return hostId === hostIdOf(host) ? host : Number.NaN;
};

/** Storage numbers an attempt per work order; each claim opens a new work order. */
export const ATTEMPT_NO = 1;
export const workIdOf = (attempt: number) => `work-${attempt}`;
/** The model's attempt a stored work order and attempt number stand for. */
export const attemptOf = (workId: string, attemptNo: number) => {
  const attempt = Number(workId.slice("work-".length));
  return workId === workIdOf(attempt) && attemptNo === ATTEMPT_NO
    ? attempt
    : Number.NaN;
};

/** The number a stored identifier names. */
export const unhex = (id: string) =>
  /^[0-9a-f]{32}$/.test(id) ? Number.parseInt(id, 16) : Number.NaN;
export const hex = (n: number) => n.toString(16).padStart(32, "0");

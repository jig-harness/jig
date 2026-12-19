/** The variables a launch on a provider account carries, read by the machine file and by the passes. */

/**
 * The variable a dispatcher's launch on a provider account sets to that
 * account's identity, `provider:<provider>:<fingerprint>`: the fingerprint
 * is of the account's credential reference and base URL, never of the key,
 * so the identity names the account the machine file declares. It is read
 * before any credential variable, since the launch also carries the
 * account's key, whose fingerprint would only name the key.
 */
export const PROVIDER_IDENTITY_VARIABLE = "JIG_PROVIDER_IDENTITY";

/** The provider account model the dispatcher pinned onto this launch's pass command. */
export const PROVIDER_MODEL_VARIABLE = "JIG_PROVIDER_MODEL";

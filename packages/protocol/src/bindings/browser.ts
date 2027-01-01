// Scope: the browser audience binding, its runtime and reply limits.
export * from "../../generated/contract/bindings/browser.ts";
export * from "../contract/binding-runtime.ts";

/** The most UTF-8 bytes the browser reads for a complete viewer.hello reply. */
export const VIEWER_HELLO_MAX_BYTES = 128 * 1024;

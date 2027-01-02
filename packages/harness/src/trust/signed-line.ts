// Scope: one signed line: a key change or a withdrawal (plugin/RECORDS.md).
// It is written and signed by the rules of the release list (manifest.ts): one
// content has one text, so its digest names it, and the signature covers the
// form's name and the body, the fields a reader does not know included.
import { verify } from "node:crypto";
import { canonicalJson, DIGEST, digestOf } from "../digest.ts";
import { isPlain, type TrustedKey } from "../manifest.ts";
import { declined, ok, type Outcome } from "../refusal.ts";
import {
  closed,
  type Fields,
  fields,
  literal,
  parseJson,
  type Reader,
  text,
} from "../shape.ts";

/** One kind of signed line. */
export interface Form<T> {
  /** The form's name without its number, such as `jig-withdrawal/v`. */
  readonly family: string;
  /** The field that holds the body. */
  readonly field: string;
  /** What a person calls it. */
  readonly what: string;
  readonly body: Reader<T>;
}

/** The number of both forms. A line that every reader must understand gets another one. */
const FORMAT = 1;
/** No line is longer: a key change names 4,096 releases at most. */
const LINE_MAX = 1024 * 1024;

const schemaOf = ({ family }: Form<unknown>): string => `${family}${FORMAT}`;

/** What the signature covers: the form's name, a newline and the canonical body. */
export const signedBytesOf = (form: Form<unknown>, body: unknown): Buffer =>
  Buffer.from(`${schemaOf(form)}\n${canonicalJson(body)}`, "utf8");

/** The whole line, with its newline. */
export const lineOf = (
  form: Form<unknown>,
  body: unknown,
  signature: { readonly keyId: string; readonly value: string },
): string =>
  `${canonicalJson({
    schema: schemaOf(form),
    [form.field]: body,
    signature: { algorithm: "ed25519", ...signature },
  })}\n`;

export interface SignedLine<T> {
  readonly line: string;
  readonly digest: string;
  readonly keyId: string;
  readonly body: T;
}

const SIGNATURE = closed({
  algorithm: literal("ed25519"),
  keyId: text(DIGEST),
  value: text(/^[A-Za-z0-9+/]{86}==$/),
});

/** The form a line says it has, when it is another number of `form`. */
function otherNumber(form: Form<unknown>, given: Fields): string | undefined {
  const { schema } = given;
  if (typeof schema !== "string" || !schema.startsWith(form.family))
    return undefined;
  const number = schema.slice(form.family.length);
  return /^[1-9]\d{0,8}$/.test(number) && number !== String(FORMAT)
    ? number
    : undefined;
}

/**
 * The line when one of the keys that `keyOf` knows signed it. `line` carries
 * its newline.
 */
export function readSignedLine<T>(
  line: string,
  form: Form<T>,
  keyOf: (keyId: string) => TrustedKey | undefined,
): Outcome<SignedLine<T>> {
  const invalid = (at: string) =>
    declined(`a ${form.what} is not valid at ${at}`);
  if (Buffer.byteLength(line, "utf8") > LINE_MAX)
    return declined(`a ${form.what} is longer than ${LINE_MAX} bytes`);
  const json = parseJson(line, fields, form.what);
  if (!json.ok) return invalid(json.at);
  const other = otherNumber(form, json.value);
  if (other !== undefined)
    return declined(
      `a ${form.what} has form ${other}, and this jig reads form ${FORMAT}: run jig uninstall --machine --yes, then the install command`,
    );
  const file = closed({
    schema: literal(schemaOf(form)),
    [form.field]: fields,
    signature: SIGNATURE,
  })(json.value, form.what);
  if (!file.ok) return invalid(file.at);
  const { signature } = file.value as { signature: Signature };
  const written = json.value[form.field];
  if (!isPlain(json.value) || `${canonicalJson(json.value)}\n` !== line)
    return declined(
      `a ${form.what} is not written in its one form, so it was changed after signing`,
    );
  const key = keyOf(signature.keyId);
  if (key === undefined)
    return declined(`a ${form.what} is signed by an unknown key`);
  const value = Buffer.from(signature.value, "base64");
  if (
    value.toString("base64") !== signature.value ||
    !verify(null, signedBytesOf(form, written), key.key, value)
  )
    return declined(`the signature of a ${form.what} is wrong`);
  const body = form.body(written, form.what);
  return body.ok
    ? ok({
        line,
        digest: digestOf(line),
        keyId: signature.keyId,
        body: body.value,
      })
    : invalid(body.at);
}

interface Signature {
  readonly keyId: string;
  readonly value: string;
}

/** The lines of a file, each with its newline, or nothing when the last one was cut. */
export function linesOf(
  written: Uint8Array,
  what: string,
): Outcome<readonly string[]> {
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      written,
    );
  } catch {
    return declined(`${what} is not UTF-8`);
  }
  if (body === "") return ok([]);
  return body.endsWith("\n")
    ? ok(
        body
          .slice(0, -1)
          .split("\n")
          .map((line) => `${line}\n`),
      )
    : declined(`${what} ends in the middle of a line`);
}

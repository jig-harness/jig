// Scope: portable repository-icon contract shared by the Hub reader and the
// Relay browser bundle. Validates bounded SVG/PNG data URIs, raw icon bytes,
// and relative repository icon paths without runtime-specific APIs.

/** Maximum raw byte size of a repository icon file (64 KiB). */
export const MAX_REPO_ICON_BYTES = 65_536;

/**
 * Conventional paths scanned in priority order when `repository.icon` is not
 * declared in `.config/jig.yaml`. Vector SVGs come first so icons scale crisply
 * and adapt to light and dark themes; `apple-touch-icon.png` and standard PNG
 * names follow.
 */
export const STANDARD_REPO_ICON_PATHS = [
  "favicon.svg",
  "public/favicon.svg",
  "apple-touch-icon.png",
  "public/apple-touch-icon.png",
  "favicon.png",
  "public/favicon.png",
  "icon.svg",
  "public/icon.svg",
  "icon.png",
  "public/icon.png",
  "logo.svg",
  "public/logo.svg",
  "logo.png",
  "public/logo.png",
] as const;

const REPO_ICON_URI_PATTERN =
  /^data:(image\/(?:svg\+xml|png));base64,([A-Za-z0-9+/]+={0,2})$/;

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Smallest complete PNG: 8-byte signature + IHDR(25) + IDAT(12) + IEND(12). */
const MIN_PNG_BYTES = 57;
/** 64 KiB of PNG can hold gigabytes of pixels, which the browser unpacks. */
const MAX_PNG_PIXELS = 2048 * 2048;
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);
const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = (CRC32_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function readChunkType(bytes: Uint8Array, offset: number): string | null {
  let type = "";
  for (let i = 0; i < 4; i += 1) {
    const b = bytes[offset + i] ?? 0;
    const isLetter = (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
    if (!isLetter) return null;
    type += String.fromCharCode(b);
  }
  return type;
}

function isValidIhdr(view: DataView, offset: number): boolean {
  const width = view.getUint32(offset, false);
  const height = view.getUint32(offset + 4, false);
  const bitDepth = view.getUint8(offset + 8);
  const colorType = view.getUint8(offset + 9);
  const compression = view.getUint8(offset + 10);
  const filter = view.getUint8(offset + 11);
  const interlace = view.getUint8(offset + 12);
  return (
    width > 0 &&
    height > 0 &&
    width * height <= MAX_PNG_PIXELS &&
    VALID_PNG_BIT_DEPTHS.has(bitDepth) &&
    VALID_PNG_COLOR_TYPES.has(colorType) &&
    compression === 0 &&
    filter === 0 &&
    interlace <= 1
  );
}

interface PngChunk {
  readonly type: string;
  readonly length: number;
  readonly dataOffset: number;
  readonly nextOffset: number;
}

function readPngChunk(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
): PngChunk | null {
  const length = view.getUint32(offset, false);
  const dataEnd = offset + 8 + length;
  if (dataEnd + 4 > bytes.length) return null;
  const type = readChunkType(bytes, offset + 4);
  if (type === null) return null;
  if (crc32(bytes, offset + 4, dataEnd) !== view.getUint32(dataEnd, false))
    return null;
  return { type, length, dataOffset: offset + 8, nextOffset: dataEnd + 4 };
}

/** Whether `bytes` hold a complete, CRC-valid PNG datastream with IHDR, IDAT, and IEND. */
export function isPngBytes(bytes: Uint8Array): boolean {
  if (
    bytes.length < MIN_PNG_BYTES ||
    bytes.length > MAX_REPO_ICON_BYTES ||
    !hasPngSignature(bytes)
  )
    return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_MAGIC.length;
  let sawIhdr = false;
  let sawIdat = false;
  while (offset + 12 <= bytes.length) {
    const chunk = readPngChunk(bytes, view, offset);
    if (chunk === null) return false;
    if (!sawIhdr) {
      if (
        chunk.type !== "IHDR" ||
        chunk.length !== 13 ||
        !isValidIhdr(view, chunk.dataOffset)
      )
        return false;
      sawIhdr = true;
    } else if (chunk.type === "IDAT") {
      sawIdat = true;
    } else if (chunk.type === "IEND") {
      return chunk.length === 0 && sawIdat && chunk.nextOffset === bytes.length;
    }
    offset = chunk.nextOffset;
  }
  return false;
}

const ALLOWED_XMLNS = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/XML/1998/namespace",
]);

const FORBIDDEN_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "link",
  "meta",
  "base",
  "audio",
  "video",
  // These draw other parts again, so a few of them can draw without end.
  "use",
  "marker",
  // A few of its steps keep a browser from drawing the page.
  "filter",
]);

/** Elements whose content is drawn again by each element that names them. */
const REDRAWN_SVG_ELEMENTS = new Set(["mask", "clippath", "pattern"]);
const MAX_SVG_DRAWINGS = 1_000_000;

const FORBIDDEN_ATTRS = new Set([
  "filter",
  "src",
  "action",
  "formaction",
  "poster",
  "cite",
  "data",
  "ping",
]);

const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9._:-]*$/;
const LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9._:-]+$/;
const UNSAFE_SCHEME_RE =
  /(?:javascript|vbscript|data|https?|ftp|file)\s*:|\/\//i;
const LOCAL_CSS_URL_RE = /url\s*\(\s*(['"]?)#[A-Za-z0-9._:-]+\1\s*\)/gi;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeCodePoint(digits: string, radix: number, fallback: string) {
  const code = Number.parseInt(digits, radix);
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : fallback;
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (match, body: string) => {
      if (body.startsWith("#x") || body.startsWith("#X"))
        return decodeCodePoint(body.slice(2), 16, match);
      if (body.startsWith("#"))
        return decodeCodePoint(body.slice(1), 10, match);
      return NAMED_ENTITIES[body] ?? match;
    },
  );
}

function isSafeSvgCss(raw: string): boolean {
  const css = decodeXmlEntities(raw)
    // A comment without an end reaches to the end, so this never rescans.
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "")
    .replace(LOCAL_CSS_URL_RE, " ");
  // An escape could spell any of the words below in another way.
  if (
    /\\|url\s*\(|filter\s*:|@import\b|expression\s*\(|(?:javascript|vbscript)\s*:/i.test(
      css,
    )
  )
    return false;
  return !UNSAFE_SCHEME_RE.test(css);
}

function isSafeSvgAttribute(
  tagLocal: string,
  attrName: string,
  rawValue: string,
): boolean {
  const lower = attrName.toLowerCase();
  const value = decodeXmlEntities(rawValue).trim();
  if (/^on[a-z]/.test(lower) || FORBIDDEN_ATTRS.has(lower)) return false;
  if (lower === "xmlns" || lower.startsWith("xmlns:"))
    return ALLOWED_XMLNS.has(value);
  if (lower === "href" || lower.endsWith(":href"))
    return LOCAL_FRAGMENT_RE.test(value);
  if (lower === "style") return isSafeSvgCss(value);
  if (
    (tagLocal === "set" || tagLocal === "animate") &&
    lower === "attributename" &&
    /^(?:href|xlink:href|filter|on[a-z])/i.test(value)
  )
    return false;
  if (/url\s*\(/i.test(value) && !isSafeSvgCss(value)) return false;
  return !UNSAFE_SCHEME_RE.test(value);
}

function skipWhitespace(source: string, index: number): number {
  let i = index;
  while (i < source.length && /\s/.test(source[i] ?? "")) i += 1;
  return i;
}

function readOneAttribute(
  tagLocal: string,
  source: string,
  start: number,
  seen: Set<string>,
): number | null {
  let i = start;
  while (i < source.length && !/[\s=/>]/.test(source[i] ?? "")) i += 1;
  const name = source.slice(start, i);
  if (!XML_NAME_RE.test(name) || seen.has(name)) return null;
  seen.add(name);
  i = skipWhitespace(source, i);
  if (source[i] !== "=") return null;
  i = skipWhitespace(source, i + 1);
  const quote = source[i];
  if (quote !== '"' && quote !== "'") return null;
  const close = source.indexOf(quote, i + 1);
  if (close === -1) return null;
  const value = source.slice(i + 1, close);
  return !value.includes("<") && isSafeSvgAttribute(tagLocal, name, value)
    ? close + 1
    : null;
}

function parseTagAttributes(
  tagLocal: string,
  source: string,
  start: number,
): { readonly end: number; readonly selfClosing: boolean } | null {
  let i = start;
  const seen = new Set<string>();
  while (i < source.length) {
    i = skipWhitespace(source, i);
    if (source[i] === ">") return { end: i + 1, selfClosing: false };
    if (source.startsWith("/>", i)) return { end: i + 2, selfClosing: true };
    const next = readOneAttribute(tagLocal, source, i, seen);
    if (next === null) return null;
    i = next;
  }
  return null;
}

function skipPrologToken(
  text: string,
  pos: number,
  allowXmlDecl: boolean,
): number | null {
  if (text.startsWith("<!--", pos)) {
    const end = text.indexOf("-->", pos + 4);
    if (end === -1 || text.slice(pos + 4, end).includes("--")) return null;
    return end + 3;
  }
  if (allowXmlDecl && text.startsWith("<?xml", pos)) {
    if (!/\s/.test(text[pos + 5] ?? "")) return null;
    const end = text.indexOf("?>", pos + 5);
    return end === -1 ? null : end + 2;
  }
  if (/^<!DOCTYPE\s+svg\s*>/i.test(text.slice(pos))) {
    const end = text.indexOf(">", pos);
    return end === -1 ? null : end + 1;
  }
  return null;
}

function localTagName(name: string): string {
  const colon = name.indexOf(":");
  return (colon === -1 ? name : name.slice(colon + 1)).toLowerCase();
}

interface SvgScanState {
  readonly stack: string[];
  sawRoot: boolean;
  elements: number;
  redrawn: number;
}

function isValidTextChunk(chunk: string, stack: readonly string[]): boolean {
  if (chunk.includes(">")) return false;
  if (stack.length === 0) return chunk.trim() === "";
  return localTagName(stack.at(-1) ?? "") === "style"
    ? isSafeSvgCss(chunk)
    : true;
}

function stepSpecialToken(
  text: string,
  pos: number,
  state: SvgScanState,
): number | null {
  if (text.startsWith("<!--", pos)) return skipPrologToken(text, pos, false);
  if (text.startsWith("<![CDATA[", pos)) {
    if (state.stack.length === 0) return null;
    const end = text.indexOf("]]>", pos + 9);
    if (end === -1) return null;
    const inStyle = localTagName(state.stack.at(-1) ?? "") === "style";
    return !inStyle || isSafeSvgCss(text.slice(pos + 9, end)) ? end + 3 : null;
  }
  return state.sawRoot ? null : skipPrologToken(text, pos, pos === 0);
}

function stepCloseTag(
  text: string,
  pos: number,
  state: SvgScanState,
): number | null {
  const gt = text.indexOf(">", pos + 2);
  if (gt === -1) return null;
  const name = text.slice(pos + 2, gt).trim();
  return XML_NAME_RE.test(name) && state.stack.pop() === name ? gt + 1 : null;
}

function stepOpenTag(
  text: string,
  pos: number,
  state: SvgScanState,
): number | null {
  let nameEnd = pos + 1;
  while (nameEnd < text.length && !/[\s/>]/.test(text[nameEnd] ?? ""))
    nameEnd += 1;
  const name = text.slice(pos + 1, nameEnd);
  if (!XML_NAME_RE.test(name)) return null;
  const local = localTagName(name);
  if (state.stack.length === 0) {
    if (state.sawRoot || local !== "svg") return null;
    state.sawRoot = true;
  }
  if (FORBIDDEN_SVG_ELEMENTS.has(local)) return null;
  state.elements += 1;
  if (REDRAWN_SVG_ELEMENTS.has(local)) state.redrawn += 1;
  const parsed = parseTagAttributes(local, text, nameEnd);
  if (parsed === null) return null;
  if (!parsed.selfClosing) state.stack.push(name);
  return parsed.end;
}

function stepElementToken(
  text: string,
  pos: number,
  state: SvgScanState,
): number | null {
  return text.startsWith("</", pos)
    ? stepCloseTag(text, pos, state)
    : stepOpenTag(text, pos, state);
}

/** Whether the drawing stays small when masks, clips and patterns are nested as
 * deep as they can be. One element names at most four of them: its mask, its
 * clip, its fill and its stroke. */
function drawsLittle({ elements, redrawn }: SvgScanState): boolean {
  const levels = redrawn + 1;
  return (
    redrawn === 0 || ((4 * elements) / levels) ** levels <= MAX_SVG_DRAWINGS
  );
}

function validateSvgText(text: string): boolean {
  const state: SvgScanState = {
    stack: [],
    sawRoot: false,
    elements: 0,
    redrawn: 0,
  };
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    const chunk = lt === -1 ? text.slice(pos) : text.slice(pos, lt);
    if (!isValidTextChunk(chunk, state.stack)) return false;
    if (lt === -1) break;
    const isSpecial = text.startsWith("<?", lt) || text.startsWith("<!", lt);
    const next = isSpecial
      ? stepSpecialToken(text, lt, state)
      : stepElementToken(text, lt, state);
    if (next === null) return false;
    pos = next;
  }
  return state.sawRoot && state.stack.length === 0 && drawsLittle(state);
}

/**
 * Whether `bytes` hold a bounded, well-formed UTF-8 SVG document with root
 * `<svg>`, no scripts or event handlers, no external resource addresses, and
 * nothing that takes a browser long to draw.
 */
export function isSvgBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > MAX_REPO_ICON_BYTES) return false;
  if (bytes.includes(0)) return false;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  return validateSvgText(text);
}

/** Media type implied by an icon path's suffix, or null for unsupported types. */
export function repoIconMediaType(
  path: string,
): "image/svg+xml" | "image/png" | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  return null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalize a relative `repository.icon` path, or return null when blank,
 * absolute, parent-climbing, containing control characters or backslashes,
 * or naming an unsupported file suffix.
 */
export function normalizeRepoIconPath(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed)
  )
    return null;
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return null;
  return repoIconMediaType(trimmed) === null ? null : trimmed;
}

function decodeBase64Bytes(payload: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(payload), (ch) => ch.charCodeAt(0));
  } catch (error) {
    if (error instanceof DOMException || error instanceof TypeError)
      return null;
    throw error;
  }
}

/**
 * Whether `value` is a bounded base64 `data:` URI whose decoded payload is a
 * valid, safe SVG or complete PNG image (<= 64 KiB decoded).
 */
export function isRepoIconDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = REPO_ICON_URI_PATTERN.exec(value);
  if (match === null) return false;
  const media = match[1];
  const payload = match[2];
  if (payload === undefined || payload.length === 0 || payload.length % 4 !== 0)
    return false;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const decodedBytes = (payload.length / 4) * 3 - padding;
  if (decodedBytes <= 0 || decodedBytes > MAX_REPO_ICON_BYTES) return false;
  const bytes = decodeBase64Bytes(payload);
  if (bytes === null || bytes.length !== decodedBytes) return false;
  return media === "image/png" ? isPngBytes(bytes) : isSvgBytes(bytes);
}

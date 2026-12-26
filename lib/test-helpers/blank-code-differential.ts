import {
  MARKDOWN_OPTIONS,
  projectSpan,
  RENDER_KINDS,
} from "../markdown-code.ts";
import {
  gfmStrikethrough,
  gfmTable,
  parse,
  postprocess,
  preprocess,
  type Token,
} from "../vendor/micromark.mjs";

const TOKEN = /\b[kK][a-zA-Z0-9]*[xX]\d+[zZ]\b/g;
const BLANK_ONLY = /^[\r\n ]*$/;
const MM_OPTS = { extensions: [gfmTable(), gfmStrikethrough()] };
const TEXT_PARSER = parse();
const EOLS = ["\n", "\r\n", "\r"] as const;

type Span = readonly [start: number, end: number];
type TokenOcc = readonly [start: number, end: number, token: string];
interface ConstructRange {
  readonly tokens: string[];
  readonly delims: Span[];
}
interface HtmlRange {
  readonly span: Span;
  readonly tokens: string[];
}

const CODE_BLOCKS = new Set(["codeFenced", "codeIndented", "codeText"]);
const DELIM_CONSTRUCTS = new Set(["codeFenced", "codeText"]);
const CODE_DELIMS = new Set(["codeFencedFence", "codeTextSequence"]);
const HTML_BLOCKS = new Set(["htmlFlow", "htmlText"]);
const HIDDEN_BLOCKS = new Set(["definition", "reference", "resource"]);
const CONTAINER_PREFIX = new Set([
  "blockQuotePrefix",
  "listItemIndent",
  "listItemPrefix",
]);
const CODE_LEAVES = new Set([
  "codeFlowValue",
  "codeTextData",
  "codeFencedFenceInfo",
  "codeFencedFenceMeta",
]);
const LABEL_LEAVES = new Set(["definitionLabelString", "referenceString"]);

const F1_CONTAINERS =
  "|> |> > |- |* |+ |1. |01) |- > |> - |- - |> \t|-\t|  ".split("|");
const F1_FENCES = ["```", "````", "~~~", "~~~~"] as const;
const F1_BODIES = [
  "",
  "x",
  "> inner",
  "- item",
  "```\ninner",
  "\tcode",
] as const;
const F1_CLOSERS = [
  "same",
  "longer",
  "shorter",
  "none",
  "dedent",
  "exit",
] as const;
const F2_PREFIXES = [
  "para",
  "Title\n=====",
  "Title\n--",
  "para\n-",
  "<!-- note -->",
  "<pre>\nhi\n</pre>",
  "<div>\n````",
  "</div>\n````",
  "</span>",
  "| a | b |\n| --- | --- |\n| `c` | d |",
  "    > quote",
  "\t> quote",
  "- item",
  "para\n01) item",
  "> quote",
  "- ```\n  x",
  "- - ```\n    x",
] as const;
const F3_REPROS = [
  "</div>\r````\r\r`````\rx | `a\\|b`\r",
  "<div>\n````\n\n> ~~~~~\n> quoted `one\n",
  "> two`\r</script>\r> ~~~~~\r",
] as const;

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addTokens(into: Set<string>, text: string | undefined): void {
  if (!text) return;
  for (const match of text.match(TOKEN) ?? []) into.add(match);
}

function matchOccurrences(text: string, baseOffset: number): TokenOcc[] {
  const found: TokenOcc[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const start = baseOffset + m.index;
    found.push([start, start + m[0].length, m[0]]);
  }
  return found;
}

function bunTokens(markdown: string): {
  code: Set<string>;
  prose: Set<string>;
  html: Set<string>;
} {
  const code = new Set<string>();
  const prose = new Set<string>();
  const html = new Set<string>();
  const note = (into: Set<string>, text: string | undefined): string => {
    addTokens(into, text);
    return "";
  };
  const callbacks: Record<string, (children: string | undefined) => string> = {
    text: (children) => children ?? "",
    codespan: (children) => note(code, children),
    code: (children) => note(code, children),
    html: (children) => note(html, children),
  };
  for (const kind of RENDER_KINDS)
    if (kind !== "codespan" && kind !== "code" && kind !== "html")
      callbacks[kind] = (children) => ` ${children ?? ""} `;
  const rendered = Bun.markdown.render(
    markdown,
    callbacks as Parameters<typeof Bun.markdown.render>[1],
    MARKDOWN_OPTIONS,
  );
  addTokens(prose, rendered);
  return { code, prose, html };
}

interface ActiveLabel {
  segments: Span[];
  cursor: number;
  end: number;
  containerDepth: number;
}

interface TokenScanState {
  code: Set<string>;
  labelCode: Set<string>;
  prose: Set<string>;
  html: Set<string>;
  codeOccs: TokenOcc[];
  codeConstructs: ConstructRange[];
  codeStack: ConstructRange[];
  labelCodeOccs: TokenOcc[];
  labelConstructs: ConstructRange[];
  proseOccs: TokenOcc[];
  htmlRanges: HtmlRange[];
  activeLabel: ActiveLabel | undefined;
  inCode: number;
  inHtml: number;
  inHidden: number;
}

function recordLabelTokenData(
  flat: string,
  segments: readonly Span[],
  start: number,
  end: number,
  active: ConstructRange,
  state: TokenScanState,
): void {
  for (const [ms, me, text] of matchOccurrences(
    flat.slice(start, end),
    start,
  )) {
    state.labelCode.add(text);
    active.tokens.push(text);
    const projected: Span[] = [];
    projectSpan(segments, ms, me, projected);
    for (const [ps, pe] of projected) state.labelCodeOccs.push([ps, pe, text]);
  }
}

function stepLabelCodeEvent(
  flat: string,
  segments: readonly Span[],
  kind: "enter" | "exit",
  type: string,
  start: number,
  end: number,
  active: ConstructRange | undefined,
  state: TokenScanState,
): ConstructRange | undefined {
  if (type === "codeText") {
    if (kind === "enter") return { tokens: [], delims: [] };
    if (active) state.labelConstructs.push(active);
    return undefined;
  }
  if (kind !== "enter" || !active) return active;
  if (type === "codeTextSequence")
    projectSpan(segments, start, end, active.delims);
  else if (type === "codeTextData")
    recordLabelTokenData(flat, segments, start, end, active, state);
  return active;
}

function collectLabelOccurrences(
  markdown: string,
  segments: readonly Span[],
  state: TokenScanState,
): void {
  if (segments.length === 0) return;
  const flat = segments.map(([s, e]) => markdown.slice(s, e)).join("");
  if (!flat.includes("`")) return;
  const bom = flat.charCodeAt(0) === 0xfeff ? 1 : 0;
  const events = postprocess(
    TEXT_PARSER.text().write(preprocess()(flat, "utf8", true)),
  );
  let active: ConstructRange | undefined;
  for (const [kind, tok] of events)
    active = stepLabelCodeEvent(
      flat,
      segments,
      kind,
      tok.type,
      tok.start.offset + bom,
      tok.end.offset + bom,
      active,
      state,
    );
}

function stepDepth(
  state: TokenScanState,
  type: string,
  delta: number,
): boolean {
  if (CODE_BLOCKS.has(type)) {
    state.inCode += delta;
    return true;
  }
  if (HTML_BLOCKS.has(type)) {
    state.inHtml += delta;
    return true;
  }
  if (HIDDEN_BLOCKS.has(type)) {
    state.inHidden += delta;
    return true;
  }
  return false;
}

function stepLabelPrefix(
  label: ActiveLabel,
  kind: "enter" | "exit",
  start: number,
  end: number,
): void {
  if (kind === "exit") {
    label.containerDepth--;
    return;
  }
  if (label.containerDepth === 0) {
    if (start > label.cursor) label.segments.push([label.cursor, start]);
    label.cursor = end;
  }
  label.containerDepth++;
}

function handleLabelEvent(
  state: TokenScanState,
  markdown: string,
  kind: "enter" | "exit",
  type: string,
  start: number,
  end: number,
): boolean {
  if (kind === "enter" && LABEL_LEAVES.has(type)) {
    state.activeLabel = { segments: [], cursor: start, end, containerDepth: 0 };
    return true;
  }
  const label = state.activeLabel;
  if (!label) return false;
  if (CONTAINER_PREFIX.has(type)) {
    stepLabelPrefix(label, kind, start, end);
    return true;
  }
  if (kind !== "exit" || !LABEL_LEAVES.has(type)) return false;
  if (label.end > label.cursor) label.segments.push([label.cursor, label.end]);
  collectLabelOccurrences(markdown, label.segments, state);
  state.activeLabel = undefined;
  return true;
}

function recordCodeLeaf(
  state: TokenScanState,
  slice: string,
  start: number,
  topCode: ConstructRange | undefined,
): void {
  for (const occ of matchOccurrences(slice, start)) {
    state.code.add(occ[2]);
    state.codeOccs.push(occ);
    if (topCode) topCode.tokens.push(occ[2]);
  }
}

function recordLeafEnter(
  state: TokenScanState,
  markdown: string,
  tok: Token,
  start: number,
  end: number,
): void {
  const { type } = tok;
  const topCode = state.codeStack[state.codeStack.length - 1];
  if (CODE_DELIMS.has(type)) {
    topCode?.delims.push([start, end]);
    return;
  }
  const slice = markdown.slice(start, end);
  if (CODE_LEAVES.has(type)) {
    recordCodeLeaf(state, slice, start, topCode);
    return;
  }
  if (type !== "data" || state.inCode || state.inHtml || state.inHidden) return;
  for (const occ of matchOccurrences(slice, start)) {
    state.prose.add(occ[2]);
    state.proseOccs.push(occ);
  }
}

function recordStructuralEvent(
  state: TokenScanState,
  markdown: string,
  kind: "enter" | "exit",
  type: string,
  start: number,
  end: number,
): void {
  if (DELIM_CONSTRUCTS.has(type)) {
    if (kind === "enter") state.codeStack.push({ tokens: [], delims: [] });
    else {
      const done = state.codeStack.pop();
      if (done) state.codeConstructs.push(done);
    }
  }
  if (kind === "enter" && HTML_BLOCKS.has(type) && state.inHtml === 0) {
    const tokens = markdown.slice(start, end).match(TOKEN) ?? [];
    for (const t of tokens) state.html.add(t);
    state.htmlRanges.push({ span: [start, end], tokens });
  }
}

function micromarkTokenClasses(markdown: string) {
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  const events = postprocess(
    parse(MM_OPTS)
      .document()
      .write(preprocess()(markdown, "utf8", true)),
  );
  const state: TokenScanState = {
    code: new Set(),
    labelCode: new Set(),
    prose: new Set(),
    html: new Set(),
    codeOccs: [],
    codeConstructs: [],
    codeStack: [],
    labelCodeOccs: [],
    labelConstructs: [],
    proseOccs: [],
    htmlRanges: [],
    activeLabel: undefined,
    inCode: 0,
    inHtml: 0,
    inHidden: 0,
  };
  for (const [kind, tok] of events) {
    const start = tok.start.offset + bom;
    const end = tok.end.offset + bom;
    if (handleLabelEvent(state, markdown, kind, tok.type, start, end)) continue;
    recordStructuralEvent(state, markdown, kind, tok.type, start, end);
    const delta = kind === "enter" ? 1 : -1;
    if (stepDepth(state, tok.type, delta) || kind === "exit") continue;
    recordLeafEnter(state, markdown, tok, start, end);
  }
  return state;
}

function buildBoundaryLabel(
  kind: number,
  t1: string,
  t2: string,
): { defLine: string; useLbl: string } {
  const up = t1.toUpperCase();
  if (kind === 1)
    return { defLine: `[STRASSE \`${up}\`]: /u`, useLbl: `Straße \`${t1}\`` };
  if (kind === 2)
    return { defLine: `[FI \`${up}\`]: /u`, useLbl: `ﬁ \`${t1}\`` };
  if (kind === 3 || kind === 4) {
    const pad = (kind === 3 ? "." : " ").repeat(999 - up.length - 2);
    return { defLine: `[\`${up}\`${pad}]: /u`, useLbl: `\`${t1}\`${pad}` };
  }
  if (kind === 5)
    return { defLine: `> [\`${up}\`\n> ${t2}]: /u`, useLbl: `\`${t1}\` ${t2}` };
  return { defLine: `[\`${up}\`]: /u`, useLbl: `\`${t1}\`` };
}

type PickFn = <T>(xs: readonly T[]) => T;

function closingFenceLine(
  closer: (typeof F1_CLOSERS)[number],
  cont: string,
  fence: string,
  tok: () => string,
): string | undefined {
  if (closer === "same") return `${cont}${fence}`;
  if (closer === "longer") return `${cont}${fence}${fence[0]}`;
  if (closer === "shorter") return `${cont}${fence.slice(0, 2)}`;
  if (closer === "dedent") return fence;
  if (closer === "exit") return `after ${tok()}`;
  return undefined;
}

function buildFenceDoc(
  rand: () => number,
  pick: PickFn,
  tok: () => string,
): string {
  const c = pick(F1_CONTAINERS);
  const f = pick(F1_FENCES);
  const eol = pick(EOLS);
  const body = pick(F1_BODIES);
  const cont = c.replace(/[-+*]|0?1[.)]/g, (m) => " ".repeat(m.length));
  const lines = [`${c}${f}${rand() < 0.4 ? `ts ${tok()}` : ""}`];
  if (body)
    for (const bl of body.split("\n")) lines.push(`${cont}${bl} ${tok()}`);
  const closer = closingFenceLine(pick(F1_CLOSERS), cont, f, tok);
  if (closer !== undefined) lines.push(closer);
  if (rand() < 0.5) lines.push(`${cont}tail \`${tok()}\` ${tok()}`);
  return lines.join(eol) + eol;
}

function buildBoundaryDoc(
  rand: () => number,
  pick: PickFn,
  tok: () => string,
): string {
  const eol = pick(EOLS);
  const t2 = tok();
  const { defLine, useLbl } = buildBoundaryLabel(
    Math.floor(rand() * 6),
    tok(),
    t2,
  );
  const useLine = pick([
    `[${useLbl}]`,
    `[${useLbl}][]`,
    `[see \`${t2}\`][${useLbl}]`,
    `![alt][${useLbl}]`,
    "",
  ]);
  const sep = rand() < 0.35 ? "\n\n" : "\n";
  const joined = `${pick(F2_PREFIXES)}${sep}${defLine}${useLine ? `\n\n${useLine}` : ""}\n`;
  return joined.replaceAll("\r\n", "\n").replaceAll("\n", eol);
}

function mixedLineMakers(tok: () => string): readonly (() => string)[] {
  return [
    () => `${tok()} \`${tok()}\` ${tok()}`,
    () => `> ${tok()} \`${tok()}`,
    () => `> ${tok()}\` ${tok()}`,
    () => "```",
    () => "````md",
    () => "~~~",
    () => "> ```",
    () => "- ```",
    () => `    ${tok()}`,
    () => `\t> ${tok()}`,
    () => `| \`${tok()} \\| x\` | ${tok()} |`,
    () => "| --- | --- |",
    () => "<div>",
    () => "</div>",
    () => "</span>",
    () => `<!-- ${tok()} -->`,
    () => `[${tok()} \`${tok()}\`]: /u`,
    () => `~~\`${tok()}\`~~ ${tok()}`,
  ];
}

export function generateDifferentialDocs(seed: number): string[] {
  const rand = seeded(seed);
  const pick: PickFn = (xs) => xs[Math.floor(rand() * xs.length)] as never;
  let seq = 0;
  const tok = () => `k${(seq++).toString(36)}x${Math.floor(rand() * 9)}z`;
  const seen = new Set<string>();
  const docs: string[] = [];
  const push = (d: string) => {
    if (!seen.has(d)) {
      seen.add(d);
      docs.push(d);
    }
  };

  while (docs.length < 500) push(buildFenceDoc(rand, pick, tok));
  while (docs.length < 1000) push(buildBoundaryDoc(rand, pick, tok));
  for (const repro of F3_REPROS) push(repro);
  const makers = mixedLineMakers(tok);
  while (docs.length < 2000) {
    const eol = pick(EOLS);
    const lines = Array.from({ length: 3 + Math.floor(rand() * 6) }, () =>
      pick(makers)(),
    );
    push(lines.join(eol) + eol);
  }
  return docs;
}

function shapeFault(doc: string, out: string): string | undefined {
  if (out.length !== doc.length)
    return `length ${out.length} !== ${doc.length}`;
  for (let j = 0; j < doc.length; j++) {
    const ok =
      out[j] === doc[j] ||
      (out[j] === " " && doc[j] !== "\r" && doc[j] !== "\n");
    if (!ok) return `mutated char at ${j}`;
  }
  return undefined;
}

function inAny(token: string, sets: readonly Set<string>[]): boolean {
  return sets.some((set) => set.has(token));
}

function checkOccurrences(
  occs: readonly TokenOcc[],
  required: Set<string> | undefined,
  excluded: readonly Set<string>[],
  isFault: (start: number, end: number) => boolean,
  tag: string,
  faults: string[],
): number {
  let agreed = 0;
  for (const [start, end, token] of occs) {
    if (
      (required !== undefined && !required.has(token)) ||
      inAny(token, excluded)
    )
      continue;
    agreed++;
    if (isFault(start, end)) faults.push(`${tag} ${token}@${start}`);
  }
  return agreed;
}

function checkDelimiters(
  constructs: readonly ConstructRange[],
  required: Set<string> | undefined,
  excluded: readonly Set<string>[],
  out: string,
  tag: string,
  faults: string[],
): void {
  for (const { tokens, delims } of constructs) {
    const hasAgreed = tokens.some(
      (t) => (required === undefined || required.has(t)) && !inAny(t, excluded),
    );
    const hasConflict = tokens.some((t) => inAny(t, excluded));
    if (!hasAgreed || hasConflict) continue;
    for (const [start, end] of delims) {
      if (!BLANK_ONLY.test(out.slice(start, end)))
        faults.push(`${tag}@${start}`);
    }
  }
}

function checkHtmlRanges(
  ranges: readonly HtmlRange[],
  bunHtml: Set<string>,
  excluded: readonly Set<string>[],
  doc: string,
  out: string,
  faults: string[],
): number {
  let agreed = 0;
  for (const {
    span: [start, end],
    tokens,
  } of ranges) {
    if (
      tokens.length === 0 ||
      !tokens.every((t) => bunHtml.has(t) && !inAny(t, excluded))
    )
      continue;
    agreed += tokens.length;
    if (out.slice(start, end) !== doc.slice(start, end))
      faults.push(`html blanked@${start}`);
  }
  return agreed;
}

export function diffFaults(
  doc: string,
  out: string,
): { agreed: number; faults: string[] } {
  const shape = shapeFault(doc, out);
  if (shape !== undefined) return { agreed: 0, faults: [shape] };
  const bun = bunTokens(doc);
  const mm = micromarkTokenClasses(doc);
  const faults: string[] = [];
  const notCode = [bun.prose, mm.prose, bun.html];
  const notProse = [bun.code, mm.code, mm.labelCode, bun.html];
  const notHtml = [bun.code, mm.code, mm.labelCode, bun.prose, mm.prose];

  const agreed =
    checkOccurrences(
      mm.codeOccs,
      bun.code,
      notCode,
      (s, e) => !BLANK_ONLY.test(out.slice(s, e)),
      "code visible",
      faults,
    ) +
    checkOccurrences(
      mm.labelCodeOccs,
      undefined,
      notCode,
      (s, e) => !BLANK_ONLY.test(out.slice(s, e)),
      "label code visible",
      faults,
    ) +
    checkOccurrences(
      mm.proseOccs,
      bun.prose,
      notProse,
      (s, e) => out.slice(s, e) !== doc.slice(s, e),
      "prose blanked",
      faults,
    ) +
    checkHtmlRanges(mm.htmlRanges, bun.html, notHtml, doc, out, faults);

  checkDelimiters(
    mm.codeConstructs,
    bun.code,
    notCode,
    out,
    "code delimiter visible",
    faults,
  );
  checkDelimiters(
    mm.labelConstructs,
    undefined,
    notCode,
    out,
    "label delimiter visible",
    faults,
  );

  return { agreed, faults };
}

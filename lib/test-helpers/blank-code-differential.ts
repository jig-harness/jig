import { MARKDOWN_OPTIONS, RENDER_KINDS } from "../markdown-code.ts";
import {
  gfmStrikethrough,
  gfmTable,
  parse,
  postprocess,
  preprocess,
} from "../vendor/micromark.mjs";

const TOKEN = /\b[kK][a-zA-Z0-9]*[xX]\d+[zZ]\b/g;
const MM_OPTS = { extensions: [gfmTable(), gfmStrikethrough()] };
const TEXT_PARSER = parse();
const EOLS = ["\n", "\r\n", "\r"] as const;

const CODE_BLOCKS = new Set(["codeFenced", "codeIndented", "codeText"]);
const HTML_BLOCKS = new Set(["htmlFlow", "htmlText"]);
const HIDDEN_BLOCKS = new Set(["definition", "reference", "resource"]);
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
    text: (children) => `${note(prose, children)}${children ?? ""}`,
    codespan: (children) => note(code, children),
    code: (children) => note(code, children),
    html: (children) => note(html, children),
  };
  for (const kind of RENDER_KINDS)
    if (kind !== "codespan" && kind !== "code" && kind !== "html")
      callbacks[kind] = (children) => children ?? "";
  Bun.markdown.render(
    markdown,
    callbacks as Parameters<typeof Bun.markdown.render>[1],
    MARKDOWN_OPTIONS,
  );
  return { code, prose, html };
}

function collectLabelTokens(raw: string, out: Set<string>): void {
  const flat = raw.replace(/^[ \t]*(?:>[ \t]*)+/gm, "");
  if (!flat.includes("`")) return;
  const bom = flat.charCodeAt(0) === 0xfeff ? 1 : 0;
  const events = postprocess(
    TEXT_PARSER.text().write(preprocess()(flat, "utf8", true)),
  );
  for (const [kind, token] of events)
    if (kind === "enter" && token.type === "codeTextData")
      addTokens(
        out,
        flat.slice(token.start.offset + bom, token.end.offset + bom),
      );
}

interface TokenScanState {
  code: Set<string>;
  labelCode: Set<string>;
  prose: Set<string>;
  inCode: number;
  inHtml: number;
  inHidden: number;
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

function micromarkTokenClasses(markdown: string): {
  code: Set<string>;
  labelCode: Set<string>;
  prose: Set<string>;
} {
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
    inCode: 0,
    inHtml: 0,
    inHidden: 0,
  };
  for (const [kind, tok] of events) {
    const delta = kind === "enter" ? 1 : -1;
    if (stepDepth(state, tok.type, delta) || kind === "exit") continue;
    const slice = markdown.slice(tok.start.offset + bom, tok.end.offset + bom);
    if (CODE_LEAVES.has(tok.type)) addTokens(state.code, slice);
    else if (LABEL_LEAVES.has(tok.type))
      collectLabelTokens(slice, state.labelCode);
    else if (
      tok.type === "data" &&
      state.inCode === 0 &&
      state.inHtml === 0 &&
      state.inHidden === 0
    )
      addTokens(state.prose, slice);
  }
  return { code: state.code, labelCode: state.labelCode, prose: state.prose };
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
  const sep = rand() < 0.35 ? eol + eol : eol;
  return (
    pick(F2_PREFIXES) +
    sep +
    defLine +
    (useLine ? eol + eol + useLine : "") +
    eol
  ).replaceAll("\n", eol);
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

function checkTokenGroup(
  tokens: Set<string>,
  required: Set<string> | undefined,
  excluded: readonly Set<string>[],
  isFault: (token: string) => boolean,
  tag: string,
  faults: string[],
): number {
  let agreed = 0;
  for (const t of tokens) {
    if ((required !== undefined && !required.has(t)) || inAny(t, excluded))
      continue;
    agreed++;
    if (isFault(t)) faults.push(`${tag} ${t}`);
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
  const agreed =
    checkTokenGroup(
      bun.code,
      mm.code,
      [bun.prose, mm.prose, bun.html],
      (t) => out.includes(t),
      "code visible",
      faults,
    ) +
    checkTokenGroup(
      mm.labelCode,
      undefined,
      [bun.prose, mm.prose, bun.html],
      (t) => out.includes(t),
      "label code visible",
      faults,
    ) +
    checkTokenGroup(
      bun.prose,
      mm.prose,
      [bun.code, mm.code, mm.labelCode, bun.html],
      (t) => !out.includes(t),
      "prose blanked",
      faults,
    );
  return { agreed, faults };
}

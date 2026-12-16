/**
 * Single-pass POSIX/Bash lexer and command walker for shell command hooks.
 * Deliberately not a shell interpreter: eval, aliases, and dynamically
 * constructed command names remain outside this syntax walker.
 */

import {
  decodeAnsiCEscape,
  EXPANDED,
  parameterMark,
} from "./drive-pass-quoting.ts";

export const MAX_SHELL_DEPTH = 32;

export const DEPTH_LIMIT_REFUSAL =
  "drive pass guard: refusing a command nested past the inspection depth limit";

export interface HereDocRecord {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
  body?: string;
  /** Set when a shell reads this body, to inspect it once it is read. */
  asShellScript?: (doc: HereDocRecord, depth: number) => string | null;
  /** Set when a command's check needs this body before it has been read. */
  whenRead?: () => string | null;
}

export interface CommandInput {
  heredocs: HereDocRecord[];
  hereStrings: string[];
  externalStdin: boolean;
  /** A here-document or here-string feeds a descriptor other than 0. */
  otherDescriptor?: boolean;
}

export type CommandInspector = (
  argv: string[],
  depth: number,
  input: CommandInput,
) => string | null;

type Token =
  | { kind: "eof" }
  | { kind: "op"; value: string }
  | { kind: "redir"; value: string; fd?: string }
  | { kind: "word"; value: string; quoted: boolean; assignment: boolean };

const REDIR_OPS = [
  "<<-",
  "<<<",
  "<<",
  "&>>",
  "&>",
  ">>",
  ">|",
  "<>",
  "<&",
  ">&",
  "<",
  ">",
];

const CONTROL_OPS = [
  ";;&",
  ";;",
  ";&",
  "&&",
  "||",
  "|&",
  ";",
  "&",
  "|",
  "(",
  ")",
];

const CASE_ARM_OPS = new Set([";;", ";&", ";;&"]);

const COMMAND_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "fi",
  "done",
  "{",
  "}",
  "!",
  "coproc",
]);

const TIME_OPTIONS_WITH_VALUE = new Set(["-f", "--format", "-o", "--output"]);

function isWordTerminator(src: string, index: number): boolean {
  const ch = src[index] ?? "";
  if (ch === "" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n")
    return true;
  if (ch === "<" || ch === ">") return src[index + 1] !== "(";
  return ";|&()".includes(ch);
}

function unescapeBacktickPair(next: string, inDoubleQuotes: boolean): string {
  if (next === "\n") return "";
  if (
    next === "\\" ||
    next === "`" ||
    next === "$" ||
    (inDoubleQuotes && next === '"')
  ) {
    return next;
  }
  return `\\${next}`;
}

function readBacktickText(
  text: string,
  start: number,
  inDoubleQuotes: boolean,
): { inner: string; end: number } {
  let inner = "";
  let index = start;
  while (index < text.length) {
    const ch = text[index] ?? "";
    if (ch === "`") return { inner, end: index + 1 };
    if (ch === "\\" && index + 1 < text.length) {
      inner += unescapeBacktickPair(text[index + 1] ?? "", inDoubleQuotes);
      index += 2;
      continue;
    }
    inner += ch;
    index++;
  }
  return { inner, end: text.length };
}

function skipDoubleQuotedRange(src: string, start: number): number | null {
  let index = start + 1;
  while (index < src.length && src[index] !== '"') {
    index += src[index] === "\\" ? 2 : 1;
  }
  return index < src.length ? index + 1 : null;
}

function skipArithmeticQuoted(src: string, index: number): number | null {
  const ch = src[index] ?? "";
  if (ch === "\\") return index + 2;
  if (ch === "'") {
    const close = src.indexOf("'", index + 1);
    return close < 0 ? null : close + 1;
  }
  return skipDoubleQuotedRange(src, index);
}

function advanceArithmeticStep(
  src: string,
  index: number,
  depth: number,
): { index: number; depth: number } | null {
  const ch = src[index] ?? "";
  if (depth === 2 && (ch === ";" || ch === "\n")) return null;
  if (ch === "\\" || ch === "'" || ch === '"') {
    const next = skipArithmeticQuoted(src, index);
    return next === null ? null : { index: next, depth };
  }
  if (ch === "(") return { index: index + 1, depth: depth + 1 };
  if (ch === ")") {
    const nextDepth = depth - 1;
    if (nextDepth === 1 && src[index + 1] !== ")") return null;
    return { index: index + 1, depth: nextDepth };
  }
  return { index: index + 1, depth };
}

function findArithmeticCommandEnd(src: string, start: number): number | null {
  let state: { index: number; depth: number } = { index: start, depth: 2 };
  while (state.index < src.length && state.depth > 0) {
    const next = advanceArithmeticStep(src, state.index, state.depth);
    if (next === null) return null;
    state = next;
  }
  return state.depth === 0 ? state.index : null;
}

function isUnquotedWord(token: Token, value: string): boolean {
  return token.kind === "word" && !token.quoted && token.value === value;
}

function readDoubleQuotedEscape(src: string, pos: number): [string, number] {
  const next = src[pos + 1];
  if (next === undefined) return ["\\", pos + 1];
  if (next === "\n") return ["", pos + 2];
  if ('"\\$`'.includes(next)) return [next, pos + 2];
  return [`\\${next}`, pos + 2];
}

class ShellScanner {
  pos = 0;
  refusal: string | null = null;
  private readonly src: string;
  private readonly inspect: CommandInspector;
  private depth: number;
  private pendingHereDocs: HereDocRecord[] = [];
  private buffered: Token | null = null;

  constructor(src: string, inspect: CommandInspector, depth = 0) {
    this.src = src;
    this.inspect = inspect;
    this.depth = depth;
  }

  scan(stopOnParen = false): string | null {
    this.parseList(stopOnParen, false);
    this.checkUnreadHereDocs();
    return this.refusal;
  }

  /** A deferred check whose body never arrived sees an empty one. */
  private checkUnreadHereDocs(): void {
    for (const doc of this.pendingHereDocs) {
      if (!doc.whenRead) continue;
      doc.body = "";
      this.recordRefusal(doc.whenRead());
    }
  }

  private recordRefusal(reason: string | null): void {
    if (this.refusal === null && reason !== null) this.refusal = reason;
  }

  /** Run one nested construct, refusing before it can exhaust the stack. */
  private nested(parse: () => void): void {
    if (this.depth >= MAX_SHELL_DEPTH) {
      this.recordRefusal(DEPTH_LIMIT_REFUSAL);
      this.buffered = null;
      this.pos = this.src.length;
      return;
    }
    this.depth++;
    parse();
    this.depth--;
  }

  private unread(token: Token): void {
    this.buffered = token;
  }

  private skipHorizontalSpace(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === " " || ch === "\t" || ch === "\r") {
        this.pos++;
      } else if (ch === "\\" && this.src[this.pos + 1] === "\n") {
        this.pos += 2;
      } else {
        return;
      }
    }
  }

  private skipSpaceAndComments(): void {
    this.skipHorizontalSpace();
    if (this.src[this.pos] !== "#") return;
    while (this.pos < this.src.length && this.src[this.pos] !== "\n")
      this.pos++;
  }

  private matchRedirOp(): string | null {
    if (
      this.src.startsWith("<(", this.pos) ||
      this.src.startsWith(">(", this.pos)
    )
      return null;
    for (const op of REDIR_OPS) {
      if (this.src.startsWith(op, this.pos)) return op;
    }
    return null;
  }

  private matchControlOp(): string | null {
    for (const op of CONTROL_OPS) {
      if (this.src.startsWith(op, this.pos)) return op;
    }
    return null;
  }

  private tryReadRedirWithFd(): Token | null {
    const rest = this.src.slice(this.pos);
    const match = /^(?:\d+|\{[A-Za-z_][A-Za-z_0-9]*\})(?=[<>](?!\())/.exec(
      rest,
    );
    if (match === null) return null;
    const saved = this.pos;
    this.pos += match[0].length;
    const op = this.matchRedirOp();
    if (op === null) {
      this.pos = saved;
      return null;
    }
    this.pos += op.length;
    return { kind: "redir", value: op, fd: match[0] };
  }

  private nextToken(): Token {
    if (this.buffered !== null) {
      const token = this.buffered;
      this.buffered = null;
      return token;
    }
    this.skipSpaceAndComments();
    if (this.pos >= this.src.length) return { kind: "eof" };
    if (this.src[this.pos] === "\n") {
      this.pos++;
      this.consumeHereDocs();
      return { kind: "op", value: "\n" };
    }
    const fdRedir = this.tryReadRedirWithFd();
    if (fdRedir !== null) return fdRedir;
    const redir = this.matchRedirOp();
    if (redir !== null) {
      this.pos += redir.length;
      return { kind: "redir", value: redir };
    }
    const op = this.matchControlOp();
    if (op !== null) {
      this.pos += op.length;
      return { kind: "op", value: op };
    }
    return this.readWord();
  }

  private readHereDocBody(doc: HereDocRecord): string {
    const lines: string[] = [];
    while (this.pos < this.src.length) {
      const nl = this.src.indexOf("\n", this.pos);
      const end = nl < 0 ? this.src.length : nl;
      const raw = this.src.slice(this.pos, end).replace(/\r$/, "");
      this.pos = nl < 0 ? this.src.length : nl + 1;
      const compared = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
      if (compared === doc.delimiter) break;
      lines.push(raw);
    }
    return lines.join("\n");
  }

  private consumeHereDocs(): void {
    while (this.pendingHereDocs.length > 0) {
      const doc = this.pendingHereDocs.shift();
      if (doc === undefined) return;
      const body = this.readHereDocBody(doc);
      doc.body = body;
      if (this.refusal !== null) continue;
      if (doc.asShellScript) {
        this.recordRefusal(doc.asShellScript(doc, this.depth));
      } else if (!doc.quoted) {
        this.scanHereDocBody(body);
      }
      if (doc.whenRead) this.recordRefusal(doc.whenRead());
    }
  }

  private scanHereDocBody(body: string): void {
    if (this.depth >= MAX_SHELL_DEPTH) {
      this.recordRefusal(DEPTH_LIMIT_REFUSAL);
      return;
    }
    const sub = new ShellScanner(body, this.inspect, this.depth + 1);
    while (sub.pos < body.length && sub.refusal === null) {
      const ch = body[sub.pos] ?? "";
      if (ch === "\\") {
        const next = body[sub.pos + 1] ?? "";
        sub.pos += next !== "" && "$`\\\n".includes(next) ? 2 : 1;
      } else if (!sub.scanExpansionAt(false, true)) {
        sub.pos++;
      }
    }
    this.recordRefusal(sub.refusal);
  }

  private scanExpansionAt(
    backtickDoubleQuoted: boolean,
    paramDoubleQuoted: boolean,
  ): boolean {
    if (this.src.startsWith("$((", this.pos)) {
      this.pos += 3;
      this.nested(() => this.scanArithmetic());
      return true;
    }
    if (this.src.startsWith("$(", this.pos)) {
      this.pos += 2;
      this.parseNestedSub();
      return true;
    }
    if (this.src.startsWith("${", this.pos)) {
      this.pos += 2;
      this.nested(() => this.scanParamExpansion(paramDoubleQuoted));
      return true;
    }
    if (this.src[this.pos] === "`") {
      this.inspectBacktick(backtickDoubleQuoted);
      return true;
    }
    return false;
  }

  private inspectBacktick(inDoubleQuotes: boolean): void {
    const { inner, end } = readBacktickText(
      this.src,
      this.pos + 1,
      inDoubleQuotes,
    );
    this.pos = end;
    this.recordRefusal(walkShellCommands(inner, this.inspect, this.depth + 1));
  }

  private readSingleQuoted(): string {
    this.pos++;
    const end = this.src.indexOf("'", this.pos);
    if (end < 0) {
      const text = this.src.slice(this.pos);
      this.pos = this.src.length;
      return text;
    }
    const text = this.src.slice(this.pos, end);
    this.pos = end + 1;
    return text;
  }

  private readAnsiCQuoted(): string {
    this.pos += 2;
    let value = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos] ?? "";
      if (ch === "'") {
        this.pos++;
        break;
      }
      if (ch === "\\" && this.pos + 1 < this.src.length) {
        const escaped = decodeAnsiCEscape(this.src, this.pos);
        value += escaped.text;
        this.pos = escaped.next;
      } else {
        value += ch;
        this.pos++;
      }
    }
    // Bash ends the string at a decoded NUL.
    return value.split(EXPANDED)[0] ?? "";
  }

  private readDoubleQuoted(): string {
    let value = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos] ?? "";
      if (ch === '"') {
        this.pos++;
        return value;
      }
      if (ch === "\\") {
        const [chunk, nextPos] = readDoubleQuotedEscape(this.src, this.pos);
        value += chunk;
        this.pos = nextPos;
        continue;
      }
      if (this.scanExpansionAt(true, true)) {
        value += EXPANDED;
        continue;
      }
      value += parameterMark(ch, this.src[this.pos + 1]) + ch;
      this.pos++;
    }
    return value;
  }

  private parseNestedSub(): void {
    if (this.depth >= MAX_SHELL_DEPTH) {
      this.recordRefusal(DEPTH_LIMIT_REFUSAL);
      return;
    }
    const savedDocs = this.pendingHereDocs;
    const savedBuf = this.buffered;
    this.pendingHereDocs = [];
    this.buffered = null;
    const sub = new ShellScanner(this.src, this.inspect, this.depth + 1);
    sub.pos = this.pos;
    this.recordRefusal(sub.scan(true));
    this.pos = sub.pos;
    this.pendingHereDocs = savedDocs;
    this.buffered = savedBuf;
  }

  private skipUnquotedStringAt(): boolean {
    const ch = this.src[this.pos] ?? "";
    if (ch === "'") {
      this.readSingleQuoted();
      return true;
    }
    if (this.src.startsWith("$'", this.pos)) {
      this.readAnsiCQuoted();
      return true;
    }
    if (ch === '"') {
      this.pos++;
      this.readDoubleQuoted();
      return true;
    }
    return false;
  }

  private scanArithmetic(): void {
    let parens = 2;
    while (this.pos < this.src.length && parens > 0) {
      const ch = this.src[this.pos] ?? "";
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (this.skipUnquotedStringAt() || this.scanExpansionAt(false, false))
        continue;
      if (ch === "(") parens++;
      else if (ch === ")") parens--;
      this.pos++;
    }
  }

  private stepParamExpansion(
    inDoubleQuotes: boolean,
    state: { braces: number; innerQuote: boolean },
  ): void {
    const ch = this.src[this.pos] ?? "";
    if (ch === "\\") {
      this.pos += 2;
      return;
    }
    if (!inDoubleQuotes && this.skipUnquotedStringAt()) return;
    if (inDoubleQuotes && ch === '"') {
      state.innerQuote = !state.innerQuote;
      this.pos++;
      return;
    }
    const nestedDouble = inDoubleQuotes || state.innerQuote;
    if (this.scanExpansionAt(nestedDouble, nestedDouble)) return;
    if (!state.innerQuote) {
      if (ch === "{") state.braces++;
      else if (ch === "}") state.braces--;
    }
    this.pos++;
  }

  private scanParamExpansion(inDoubleQuotes: boolean): void {
    const state = { braces: 1, innerQuote: false };
    while (this.pos < this.src.length && state.braces > 0) {
      this.stepParamExpansion(inDoubleQuotes, state);
    }
  }

  private readWordEscape(): { text: string; quoted: boolean } {
    if (this.src[this.pos + 1] === "\n") {
      this.pos += 2;
      return { text: "", quoted: false };
    }
    if (this.pos + 1 < this.src.length) {
      const text = this.src[this.pos + 1] ?? "";
      this.pos += 2;
      return { text, quoted: true };
    }
    this.pos++;
    return { text: "\\", quoted: false };
  }

  private readQuotedWordPart(): string | null {
    const ch = this.src[this.pos] ?? "";
    if (ch === "'") return this.readSingleQuoted();
    if (this.src.startsWith("$'", this.pos)) return this.readAnsiCQuoted();
    if (ch === '"' || this.src.startsWith('$"', this.pos)) {
      this.pos += ch === "$" ? 2 : 1;
      return this.readDoubleQuoted();
    }
    return null;
  }

  private readWordExpansion(): string | null {
    if (
      this.src.startsWith("<(", this.pos) ||
      this.src.startsWith(">(", this.pos)
    ) {
      this.pos += 2;
      this.parseNestedSub();
      return `${EXPANDED}()`;
    }
    return this.scanExpansionAt(false, false) ? `${EXPANDED}$` : null;
  }

  private readWord(): Token {
    let value = "";
    let quoted = false;
    let assignment = false;
    while (
      this.pos < this.src.length &&
      !isWordTerminator(this.src, this.pos)
    ) {
      if (this.src[this.pos] === "\\") {
        const escaped = this.readWordEscape();
        value += escaped.text;
        quoted = quoted || escaped.quoted;
        continue;
      }
      const quotedPart = this.readQuotedWordPart();
      if (quotedPart !== null) {
        quoted = true;
        value += quotedPart;
        continue;
      }
      const expanded = this.readWordExpansion();
      if (expanded !== null) {
        value += expanded;
        continue;
      }
      const ch = this.src[this.pos++] ?? "";
      value += parameterMark(ch, this.src[this.pos]);
      if (
        ch === "=" &&
        !quoted &&
        !assignment &&
        /^[A-Za-z_][A-Za-z_0-9]*\+?$/.test(value)
      ) {
        assignment = true;
      }
      value += ch;
    }
    return { kind: "word", value, quoted, assignment };
  }

  private tryArithmeticCommand(): boolean {
    if (this.src[this.pos] !== "(") return false;
    const end = findArithmeticCommandEnd(this.src, this.pos + 1);
    if (end === null) return false;
    const inner = this.src.slice(this.pos + 1, end - 2);
    this.pos = end;
    // Also inspect `inner` as a command list so POSIX shells where `((cmd))`
    // is a nested subshell cannot hide a push/merge while `(( 1 << 2 ))` does
    // not queue a heredoc on the outer stream.
    this.recordRefusal(walkShellCommands(inner, this.inspect, this.depth + 1));
    return true;
  }

  private handleListOperator(
    op: string,
    stopOnParen: boolean,
    stopOnCaseEnd: boolean,
  ): "stop" | "continue" {
    if (op === ")" && stopOnParen) return "stop";
    if (stopOnCaseEnd && CASE_ARM_OPS.has(op)) {
      this.unread({ kind: "op", value: op });
      return "stop";
    }
    if (op === "(" && !this.tryArithmeticCommand()) {
      this.nested(() => this.parseList(true, false));
    }
    return "continue";
  }

  private parseList(stopOnParen: boolean, stopOnCaseEnd: boolean): void {
    let pipedIn = false;
    while (this.refusal === null) {
      const token = this.nextToken();
      if (token.kind === "eof") return;
      if (token.kind === "op") {
        if (
          this.handleListOperator(token.value, stopOnParen, stopOnCaseEnd) ===
          "stop"
        )
          return;
        pipedIn = token.value === "|" || token.value === "|&";
        continue;
      }
      if (stopOnCaseEnd && isUnquotedWord(token, "esac")) {
        this.unread(token);
        return;
      }
      pipedIn = this.parseListItem(token, stopOnParen, stopOnCaseEnd, pipedIn);
    }
  }

  private parseListItem(
    token: Exclude<Token, { kind: "eof" | "op" }>,
    stopOnParen: boolean,
    stopOnCaseEnd: boolean,
    pipedIn: boolean,
  ): boolean {
    if (
      token.kind === "word" &&
      !token.quoted &&
      this.handleCommandKeyword(token.value, stopOnParen)
    ) {
      return token.value === "time" || token.value === "!" ? pipedIn : false;
    }
    return this.parseSimpleCommand(token, stopOnParen, stopOnCaseEnd, pipedIn);
  }

  private handleCommandKeyword(word: string, stopOnParen: boolean): boolean {
    if (COMMAND_KEYWORDS.has(word)) return true;
    if (word === "time") {
      this.skipTimePrefixFlags();
      return true;
    }
    if (word === "for" || word === "select") {
      this.parseForHeader(stopOnParen);
      return true;
    }
    if (word === "case") {
      this.parseCaseClause();
      return true;
    }
    if (word === "function") {
      this.parseFunctionHeader();
      return true;
    }
    if (word === "[[") {
      this.parseDoubleBracket();
      return true;
    }
    return false;
  }

  private skipTimePrefixFlags(): void {
    while (this.refusal === null) {
      const next = this.nextToken();
      if (next.kind !== "word" || next.quoted || !next.value.startsWith("-")) {
        this.unread(next);
        return;
      }
      if (next.value === "--") return;
      if (TIME_OPTIONS_WITH_VALUE.has(next.value)) this.nextToken();
    }
  }

  private nextNonNewlineToken(): Token {
    let token = this.nextToken();
    while (token.kind === "op" && token.value === "\n")
      token = this.nextToken();
    return token;
  }

  private parseForHeader(stopOnParen: boolean): void {
    this.skipSpaceAndComments();
    if (this.src.startsWith("((", this.pos)) {
      this.pos += 2;
      this.scanArithmetic();
      return;
    }
    const variable = this.nextToken();
    if (variable.kind !== "word") {
      this.unread(variable);
      return;
    }
    const next = this.nextNonNewlineToken();
    if (isUnquotedWord(next, "in")) {
      this.consumeForItems(stopOnParen);
    } else {
      this.unread(next);
    }
  }

  private consumeForItems(stopOnParen: boolean): void {
    while (this.refusal === null) {
      const item = this.nextToken();
      if (item.kind === "eof") return;
      if (item.kind === "op") {
        if (item.value === ")" && stopOnParen) this.unread(item);
        return;
      }
    }
  }

  private consumeCasePattern(first: Token): boolean {
    let token =
      first.kind === "op" && first.value === "(" ? this.nextToken() : first;
    while (token.kind !== "eof") {
      if (token.kind === "op" && token.value === ")") return true;
      if (isUnquotedWord(token, "esac")) return false;
      token = this.nextToken();
    }
    return false;
  }

  private parseCaseClause(): void {
    if (this.nextToken().kind === "eof") return;
    const inKeyword = this.nextNonNewlineToken();
    if (!isUnquotedWord(inKeyword, "in")) {
      this.unread(inKeyword);
      return;
    }
    while (this.refusal === null) {
      const token = this.nextNonNewlineToken();
      if (token.kind === "eof" || isUnquotedWord(token, "esac")) return;
      if (!this.consumeCasePattern(token)) return;
      this.nested(() => this.parseList(false, true));
      const after = this.nextToken();
      if (!(after.kind === "op" && CASE_ARM_OPS.has(after.value))) {
        this.unread(after);
      }
    }
  }

  private parseFunctionHeader(): void {
    const name = this.nextToken();
    if (name.kind !== "word") {
      this.unread(name);
      return;
    }
    const maybeOpen = this.nextToken();
    if (maybeOpen.kind !== "op" || maybeOpen.value !== "(") {
      this.unread(maybeOpen);
      return;
    }
    const maybeClose = this.nextToken();
    if (maybeClose.kind !== "op" || maybeClose.value !== ")") {
      this.unread(maybeClose);
    }
  }

  private parseDoubleBracket(): void {
    while (this.refusal === null) {
      const token = this.nextToken();
      if (token.kind === "eof" || isUnquotedWord(token, "]]")) return;
    }
  }

  private consumeArrayLiteral(): void {
    const open = this.nextToken();
    if (open.kind !== "op" || open.value !== "(") {
      this.unread(open);
      return;
    }
    while (this.refusal === null) {
      const item = this.nextToken();
      if (item.kind === "eof" || (item.kind === "op" && item.value === ")"))
        return;
    }
  }

  private consumeRedirection(
    op: string,
    fd: string | undefined,
    input: CommandInput,
  ): void {
    const isStdin = fd === undefined || /^0+$/.test(fd);
    if (!isStdin && (op === "<<" || op === "<<-" || op === "<<<"))
      input.otherDescriptor = true;
    const target = this.nextToken();
    if (op === "<<" || op === "<<-") {
      if (target.kind === "word") {
        const doc: HereDocRecord = {
          // The shell does not expand a delimiter.
          delimiter: target.value.replaceAll(EXPANDED, ""),
          quoted: target.quoted,
          stripTabs: op === "<<-",
        };
        this.pendingHereDocs.push(doc);
        input.heredocs.push(doc);
      }
      return;
    }
    if (op === "<<<") {
      if (target.kind === "word") input.hereStrings.push(target.value);
      return;
    }
    // An explicit descriptor 0 is replaced by any operator, `0>&3` included.
    if (op === "<" || op === "<>" || op === "<&" || (fd && isStdin)) {
      input.externalStdin = true;
    }
  }

  private handleSimpleCommandOp(
    op: string,
    isPossibleFunction: boolean,
    stopOnParen: boolean,
    stopOnCaseEnd: boolean,
  ): "function" | "break" {
    if (op === "(" && isPossibleFunction) {
      const close = this.nextToken();
      if (close.kind === "op" && close.value === ")") return "function";
      this.unread(close);
    }
    if (
      (op === ")" && stopOnParen) ||
      (stopOnCaseEnd && CASE_ARM_OPS.has(op))
    ) {
      this.unread({ kind: "op", value: op });
    }
    return "break";
  }

  private appendSimpleCommandToken(
    token: Exclude<Token, { kind: "eof" | "op" }>,
    argv: string[],
    state: { firstUnquoted: boolean },
    input: CommandInput,
  ): void {
    if (token.kind === "redir") {
      this.consumeRedirection(token.value, token.fd, input);
      return;
    }
    if (argv.length === 0 && token.assignment) {
      if (token.value.endsWith("=") && this.src[this.pos] === "(")
        this.consumeArrayLiteral();
      return;
    }
    if (argv.length === 0) state.firstUnquoted = !token.quoted;
    argv.push(token.value);
  }

  private parseSimpleCommand(
    first: Token,
    stopOnParen: boolean,
    stopOnCaseEnd: boolean,
    pipedIn: boolean,
  ): boolean {
    const argv: string[] = [];
    const state = { firstUnquoted: false };
    const input: CommandInput = {
      heredocs: [],
      hereStrings: [],
      externalStdin: pipedIn,
    };
    let endsWithPipe = false;
    for (
      let token: Token = first;
      this.refusal === null && token.kind !== "eof";
      token = this.nextToken()
    ) {
      if (token.kind === "op") {
        const outcome = this.handleSimpleCommandOp(
          token.value,
          argv.length === 1 && state.firstUnquoted,
          stopOnParen,
          stopOnCaseEnd,
        );
        if (outcome === "function") return false;
        endsWithPipe = token.value === "|" || token.value === "|&";
        break;
      }
      this.appendSimpleCommandToken(token, argv, state, input);
    }
    if (this.refusal === null && argv.length > 0) {
      this.recordRefusal(this.inspect(argv, this.depth, input));
    }
    return endsWithPipe;
  }
}

/** Walk every simple command and shell expansion in `command`, stopping at the first refusal. */
export function walkShellCommands(
  command: string,
  inspect: CommandInspector,
  depth = 0,
): string | null {
  if (depth >= MAX_SHELL_DEPTH) return DEPTH_LIMIT_REFUSAL;
  const text = command.replaceAll(EXPANDED, "");
  return new ShellScanner(text, inspect, depth).scan();
}

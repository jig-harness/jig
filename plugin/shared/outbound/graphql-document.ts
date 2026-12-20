/** What a GraphQL document does, read without running it. Portable. */

/** Where a block string starting at `i` ends. */
function afterBlockString(document: string, start: number): number {
  let i = start + 3;
  while (i < document.length && !document.startsWith('"""', i))
    i += document.startsWith('\\"""', i) ? 4 : 1;
  return i + 3;
}

/** Where a string starting at `i` ends. */
function afterString(document: string, start: number): number {
  let i = start + 1;
  while (
    i < document.length &&
    document[i] !== '"' &&
    document[i] !== "\n" &&
    document[i] !== "\r"
  )
    i += document[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** Where a comment starting at `i` ends. */
function afterComment(document: string, start: number): number {
  let i = start;
  while (i < document.length && document[i] !== "\n" && document[i] !== "\r")
    i += 1;
  return i;
}

/** Whether a GraphQL document holds a mutation or a subscription, which are never sent again: a lexical scan that skips strings, block strings and comments, so none hides or fakes a keyword. */
export function writesOrStreams(document: string): boolean {
  let code = "";
  let i = 0;
  while (i < document.length) {
    const c = document[i];
    if (document.startsWith('"""', i)) {
      i = afterBlockString(document, i);
      code += " ";
    } else if (c === '"') {
      i = afterString(document, i);
      code += " ";
    } else if (c === "#") {
      i = afterComment(document, i);
    } else {
      code += c;
      i += 1;
    }
  }
  return /\b(?:mutation|subscription)\b/.test(code);
}

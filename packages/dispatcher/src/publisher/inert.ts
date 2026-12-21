// Scope: what an agent wrote, as the publisher may post it under its own
// account. The agent read text of strangers, so what it wrote notifies nobody,
// starts no bot, links only into the repository itself, leaves no trace on
// another repository's issues and hides nothing.
const GAP = "\u200b";
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** An invisible gap ends each mention, link, reference, tag and entity. */
const broken = (text: string) =>
  text
    .replace(/@(?=[\w-])/g, `@${GAP}`)
    .replace(/&(?=#|\w+;)/g, `&${GAP}`)
    .replace(/:(?=\/\/)/g, `:${GAP}`)
    .replace(/\bwww(?=\.)/gi, `www${GAP}`)
    .replace(/\](?=[(:[])/g, `]${GAP}`)
    .replace(/<(?=[a-z!/?])/gi, `<${GAP}`)
    .replace(/(?<=[\w.-])#(?=\d)/g, `#${GAP}`);

/** `origin` is the forge's, such as `https://github.com`. */
export function inert(text: string, origin: string, repo: string): string {
  const link = `${escaped(`${origin}/${repo}`)}/[\\w./#?=-]*`;
  const own = new RegExp(
    `(\\]\\(${link}\\)|${link}|(?<![\\w./-])${escaped(repo)}#\\d+)`,
    "gi",
  );
  return text
    .split(own)
    .map((part, at) => (at % 2 && !part.includes("..") ? part : broken(part)))
    .join("");
}

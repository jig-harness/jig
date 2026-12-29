/**
 * The picture a chat or a social network shows beside a link to the site: the
 * home page's opening. `bun run preview-picture` in website/ builds the site,
 * takes it from there and records the words it shows; `preview.test.ts` fails when
 * README.md no longer opens with them.
 */
export const PREVIEW = {
  path: "/preview.jpg",
  width: 1200,
  height: 630,
  alt: "Jig's home page: many changes at once, from issue to merge, with a figure of the steps a change goes through.",
} as const;

/** What the picture shows, and its size, written beside it when it is taken. */
export interface PreviewRecord {
  readonly width: number;
  readonly height: number;
  readonly headline: string;
  readonly statement: string;
  readonly available: string;
  /** The digest of the picture itself. */
  readonly sha256: string;
}

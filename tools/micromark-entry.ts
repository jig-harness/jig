// The parts of micromark and its GFM table and strikethrough extensions that
// `lib/markdown-code.ts` imports. `tools/vendor-micromark.ts` bundles this
// file from the pinned packages into `lib/vendor/micromark.mjs`; add a name
// here, then run `bun tools/vendor-micromark.ts`.
export { parse, postprocess, preprocess } from "micromark";
export { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
export { gfmTable } from "micromark-extension-gfm-table";

// Scope: the `review-reflections` skill's script.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  review: async () => ({
    label: "review.ts",
    run: given((await import("./review.ts")).main),
  }),
};

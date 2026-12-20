/** Turn a branch that edited the changelog or the version into one that carries a change note (`bun convert.ts [--base <ref>] [--dry-run] [--json]`). The conversion is in `shared/changelog/convert.ts`. */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { convertMain } from "../../../../../plugin/shared/changelog/convert.ts";

if (import.meta.main) runMain("convert", convertMain);

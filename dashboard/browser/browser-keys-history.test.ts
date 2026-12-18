import { testViewKeys } from "./browser-keys.ts";
import { browserSuite } from "./browser-suite.ts";

testViewKeys(await browserSuite(), "history");

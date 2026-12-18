import { testGlobalKeys } from "./browser-keys.ts";
import { browserSuite } from "./browser-suite.ts";

testGlobalKeys(await browserSuite());

import { testScenarioMatrix } from "./browser-matrix.ts";
import { browserSuite, PHONE } from "./browser-suite.ts";

testScenarioMatrix(await browserSuite(), "phone", PHONE, "light");

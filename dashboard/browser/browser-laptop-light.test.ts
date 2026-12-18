import { testScenarioMatrix } from "./browser-matrix.ts";
import { browserSuite, LAPTOP } from "./browser-suite.ts";

testScenarioMatrix(await browserSuite(), "laptop", LAPTOP, "light");

// Scope: the replay for the obligation `dispatcher.route-work-order`: the
// recorded cases run through the handler and must give the recorded answers.
// The suite name is the obligation id, which the replay task reads to see
// that every obligation of this package ran.
import { describe, expect, test } from "bun:test";
import type { WorkOrder } from "@jig/protocol";
import {
  routeWorkOrder,
  type Routing,
} from "../src/handlers/route-work-order.ts";
import cases from "./route-work-order.cases.json";

describe("dispatcher.route-work-order", () => {
  for (const item of cases as {
    name: string;
    order: WorkOrder;
    expected: Routing;
  }[])
    test(item.name, () => {
      expect(routeWorkOrder(item.order)).toEqual(item.expected);
    });
});

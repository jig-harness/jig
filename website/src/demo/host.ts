// What the page around a demo frame offers it (scripts/dashboard-demo.ts).
import type { DemoHub } from "./hub.ts";

export interface DemoHost {
  readonly hub: DemoHub;
}
declare global {
  interface Window {
    jigDemo?: DemoHost;
  }
}

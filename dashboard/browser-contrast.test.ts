import { describe, expect, it } from "bun:test";
import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  wcagTextThreshold,
} from "./browser-contrast.ts";

describe("WCAG AA contrast math", () => {
  it("parses rgb(), rgba(), and hex colors and composites alpha cleanly", () => {
    expect(parseCssColor("rgb(16, 37, 55)")).toEqual({
      r: 16,
      g: 37,
      b: 55,
      a: 1,
    });
    expect(parseCssColor("rgba(0, 0, 0, 0.5)")).toEqual({
      r: 0,
      g: 0,
      b: 0,
      a: 0.5,
    });
    expect(parseCssColor("#ffffff")).toEqual({
      r: 255,
      g: 255,
      b: 255,
      a: 1,
    });
    expect(parseCssColor("color(srgb 0.5 0.25 1 / 0.5)")).toEqual({
      r: 128,
      g: 64,
      b: 255,
      a: 0.5,
    });
    expect(parseCssColor("rgb(50% 100% 0% / 50%)")).toEqual({
      r: 128,
      g: 255,
      b: 0,
      a: 0.5,
    });
    expect(parseCssColor("color(srgb 50% 25% 100% / 50%)")).toEqual({
      r: 128,
      g: 64,
      b: 255,
      a: 0.5,
    });
    expect(parseCssColor("rgb(10px 20 30)")).toBeNull();
    expect(parseCssColor("oklch(0.6 0.1 200)")).toBeNull();
    expect(
      compositeOver(
        { r: 0, g: 0, b: 0, a: 0.5 },
        { r: 255, g: 255, b: 255, a: 1 },
      ),
    ).toEqual({ r: 128, g: 128, b: 128, a: 1 });
  });

  it("computes standard WCAG 2.1 contrast ratios and text thresholds", () => {
    expect(
      contrastRatio(
        { r: 0, g: 0, b: 0, a: 1 },
        { r: 255, g: 255, b: 255, a: 1 },
      ),
    ).toBeCloseTo(21, 2);
    expect(
      contrastRatio(
        { r: 118, g: 118, b: 118, a: 1 },
        { r: 255, g: 255, b: 255, a: 1 },
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(wcagTextThreshold(14, 400)).toBe(4.5);
    expect(wcagTextThreshold(24, 400)).toBe(3);
    expect(wcagTextThreshold(18.67, 700)).toBe(3);
    expect(wcagTextThreshold(18, 700)).toBe(4.5);
  });
});

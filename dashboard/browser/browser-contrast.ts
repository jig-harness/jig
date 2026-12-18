/**
 * WCAG 2.1 AA contrast math and real-browser DOM contrast / focus audits for
 * the Relay dashboard acceptance tests.
 *
 * Checks:
 * - Text contrast >= 4.5:1 (normal text) and >= 3:1 (large text: >= 24px
 *   regular or >= 18.66px bold).
 * - Interactive control boundary / fill contrast >= 3:1 (WCAG 2.1 SC 1.4.11)
 *   in both Light and Dark themes.
 * - Visible keyboard focus indicator on the focused element.
 */
import type { Page } from "playwright-core";

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface ContrastViolation {
  kind: "text" | "control" | "parse";
  selector: string;
  text: string;
  ratio: number;
  required: number;
  fg: string;
  bg: string;
}

export interface ContrastAuditReport {
  checkedText: number;
  checkedControls: number;
  violations: ContrastViolation[];
}

export interface FocusIndicatorCheck {
  tag: string;
  text: string;
  visible: boolean;
  outlineStyle: string;
  outlineWidth: number;
  outlineColor: string;
  boxShadow: string;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseHexColor(hex: string): RgbaColor | null {
  if (hex.length === 3 || hex.length === 4) {
    const c0 = hex.charAt(0);
    const c1 = hex.charAt(1);
    const c2 = hex.charAt(2);
    const c3 = hex.charAt(3);
    const r = Number.parseInt(c0 + c0, 16);
    const g = Number.parseInt(c1 + c1, 16);
    const b = Number.parseInt(c2 + c2, 16);
    const a = hex.length === 4 ? Number.parseInt(c3 + c3, 16) / 255 : 1;
    return [r, g, b, a].some(Number.isNaN) ? null : { r, g, b, a };
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a].some(Number.isNaN) ? null : { r, g, b, a };
  }
  return null;
}

const CSS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(%)?$/;

function parseCssNumber(
  token: string | undefined,
  percentScale: number,
): number | null {
  if (token === undefined) return null;
  const match = CSS_NUMBER_RE.exec(token.trim());
  if (match === null) return null;
  const value = Number.parseFloat(token);
  if (!Number.isFinite(value)) return null;
  return match[1] === "%" ? (value / 100) * percentScale : value;
}

function parseRgbFunction(inner: string): RgbaColor | null {
  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const [rgbPart = "", alphaPart] = slashParts;
  const channels = rgbPart
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (channels.length < 3 || channels.length > 4) return null;
  if (alphaPart !== undefined && channels.length !== 3) return null;
  const [c0, c1, c2, c3] = channels;
  const r = parseCssNumber(c0, 255);
  const g = parseCssNumber(c1, 255);
  const b = parseCssNumber(c2, 255);
  const alphaToken = alphaPart ?? c3;
  const a = alphaToken === undefined ? 1 : parseCssNumber(alphaToken, 1);
  if (r === null || g === null || b === null || a === null) return null;
  return {
    r: clampByte(r),
    g: clampByte(g),
    b: clampByte(b),
    a: Math.max(0, Math.min(1, a)),
  };
}

function parseSrgbColorFunction(inner: string): RgbaColor | null {
  const slashParts = inner.split("/");
  if (slashParts.length > 2) return null;
  const [spaceAndRgb = "", alphaPart] = slashParts;
  const tokens = spaceAndRgb.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] !== "srgb" || tokens.length !== 4) return null;
  const r = parseCssNumber(tokens[1], 1);
  const g = parseCssNumber(tokens[2], 1);
  const b = parseCssNumber(tokens[3], 1);
  const a = alphaPart === undefined ? 1 : parseCssNumber(alphaPart, 1);
  if (r === null || g === null || b === null || a === null) return null;
  return {
    r: clampByte(r * 255),
    g: clampByte(g * 255),
    b: clampByte(b * 255),
    a: Math.max(0, Math.min(1, a)),
  };
}

/** Parses CSS `rgb()`, `rgba()`, `color(srgb ...)`, hex (`#rgb`, `#rrggbb`, `#rrggbbaa`), and `transparent`. */
export function parseCssColor(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase();
  if (s === "" || s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (s.startsWith("#")) return parseHexColor(s.slice(1));
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgbMatch?.[1] !== undefined) return parseRgbFunction(rgbMatch[1].trim());
  const colorMatch = /^color\(([^)]+)\)$/.exec(s);
  if (colorMatch?.[1] !== undefined) {
    return parseSrgbColorFunction(colorMatch[1].trim());
  }
  return null;
}

/** Composites `fg` over opaque or translucent `bg` using Porter-Duff source-over. */
export function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const aOut = fg.a + bg.a * (1 - fg.a);
  if (aOut <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: clampByte((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / aOut),
    g: clampByte((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / aOut),
    b: clampByte((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / aOut),
    a: Math.round(aOut * 1000) / 1000,
  };
}

function linearChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(c: RgbaColor): number {
  return (
    0.2126 * linearChannel(c.r) +
    0.7152 * linearChannel(c.g) +
    0.0722 * linearChannel(c.b)
  );
}

/** WCAG 2.1 contrast ratio in `[1, 21]`. */
export function contrastRatio(a: RgbaColor, b: RgbaColor): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG 2.1 AA minimum contrast ratio for text given computed font size (px) and weight. */
export function wcagTextThreshold(
  fontSizePx: number,
  fontWeight: number,
): number {
  if (fontSizePx >= 24) return 3;
  if (fontWeight >= 700 && fontSizePx >= 18.66) return 3;
  return 4.5;
}

interface RawTextSample {
  selector: string;
  text: string;
  fg: string;
  bgChain: string[];
  fontSize: number;
  fontWeight: number;
}

interface RawControlSample {
  selector: string;
  text: string;
  fill: string;
  visibleBorderColors: string[];
  parentBgChain: string[];
}

function compositeChain(
  chain: readonly string[],
): { ok: true; color: RgbaColor } | { ok: false; raw: string } {
  let base: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const raw = chain[i];
    if (raw === undefined || raw.trim() === "") continue;
    const parsed = parseCssColor(raw);
    if (parsed === null) return { ok: false, raw };
    if (parsed.a > 0) base = compositeOver(parsed, base);
  }
  return { ok: true, color: base };
}

function parseViolation(
  selector: string,
  text: string,
  fg: string,
  bg: string,
): ContrastViolation {
  return {
    kind: "parse",
    selector,
    text,
    ratio: 0,
    required: 0,
    fg,
    bg,
  };
}

function formatRgb(c: RgbaColor): string {
  return `rgb(${c.r}, ${c.g}, ${c.b})`;
}

function evaluateTextSample(sample: RawTextSample): ContrastViolation | null {
  const fgRaw = parseCssColor(sample.fg);
  if (fgRaw === null) {
    return parseViolation(
      sample.selector,
      sample.text,
      sample.fg,
      "unparsed-fg",
    );
  }
  const bgResult = compositeChain(sample.bgChain);
  if (!bgResult.ok) {
    return parseViolation(
      sample.selector,
      sample.text,
      sample.fg,
      `unparsed-bg:${bgResult.raw}`,
    );
  }
  const bg = bgResult.color;
  const fg = compositeOver(fgRaw, bg);
  const required = wcagTextThreshold(sample.fontSize, sample.fontWeight);
  const ratio = contrastRatio(fg, bg);
  if (ratio + 0.01 >= required) return null;
  return {
    kind: "text",
    selector: sample.selector,
    text: sample.text,
    ratio: Math.round(ratio * 100) / 100,
    required,
    fg: formatRgb(fg),
    bg: formatRgb(bg),
  };
}

function bestBorderContrast(
  sample: RawControlSample,
  parentBg: RgbaColor,
  fill: RgbaColor,
):
  | { ok: true; contrast: number; color: RgbaColor }
  | { ok: false; violation: ContrastViolation } {
  let contrast = 0;
  let color = fill;
  for (const raw of sample.visibleBorderColors) {
    const parsed = parseCssColor(raw);
    if (parsed === null) {
      return {
        ok: false,
        violation: parseViolation(
          sample.selector,
          sample.text,
          raw,
          "unparsed-border",
        ),
      };
    }
    if (parsed.a <= 0) continue;
    const resolved = compositeOver(parsed, parentBg);
    const ratio = Math.max(
      contrastRatio(resolved, parentBg),
      contrastRatio(resolved, fill),
    );
    if (ratio >= contrast) {
      contrast = ratio;
      color = resolved;
    }
  }
  return { ok: true, contrast, color };
}

function evaluateControlSample(sample: RawControlSample): {
  checked: boolean;
  violation: ContrastViolation | null;
} {
  const bgRaw = parseCssColor(sample.fill);
  if (bgRaw === null) {
    return {
      checked: true,
      violation: parseViolation(
        sample.selector,
        sample.text,
        sample.fill,
        "unparsed-fill",
      ),
    };
  }
  const hasVisibleBorder = sample.visibleBorderColors.length > 0;
  const hasDistinctFill = bgRaw.a > 0.05;
  if (!hasVisibleBorder && !hasDistinctFill) {
    return { checked: false, violation: null };
  }
  const parentResult = compositeChain(sample.parentBgChain);
  if (!parentResult.ok) {
    return {
      checked: true,
      violation: parseViolation(
        sample.selector,
        sample.text,
        sample.fill,
        `unparsed-bg:${parentResult.raw}`,
      ),
    };
  }
  const parentBg = parentResult.color;
  const fill = bgRaw.a > 0 ? compositeOver(bgRaw, parentBg) : parentBg;
  const fillContrast = contrastRatio(fill, parentBg);
  const border = bestBorderContrast(sample, parentBg, fill);
  if (!border.ok) return { checked: true, violation: border.violation };
  const best = Math.max(fillContrast, border.contrast);
  if (best + 0.01 >= 3) return { checked: true, violation: null };
  return {
    checked: true,
    violation: {
      kind: "control",
      selector: sample.selector,
      text: sample.text,
      ratio: Math.round(best * 100) / 100,
      required: 3,
      fg: formatRgb(hasVisibleBorder ? border.color : fill),
      bg: formatRgb(parentBg),
    },
  };
}

/**
 * Runs a live WCAG 2.1 AA contrast audit against all visible text nodes and
 * visible interactive controls on the active Playwright page.
 */
export async function auditPageContrast(
  page: Page,
): Promise<ContrastAuditReport> {
  const { textSamples, controlSamples } = await page.evaluate(() => {
    const CONTROL_SELECTOR =
      'button:not(:disabled), select:not(:disabled), input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), [role="button"], .relayTheme, .relayQuickLinks a, .relayNav a[aria-current="page"], .healthDayBtn';

    function describeEl(el: Element): string {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : "";
      return `${tag}${id}${cls}`;
    }

    function isHidden(el: Element): boolean {
      let cur: Element | null = el;
      while (cur) {
        const cs = getComputedStyle(cur);
        if (
          cs.display === "none" ||
          cs.visibility === "hidden" ||
          Number.parseFloat(cs.opacity) < 0.05
        )
          return true;
        const rect = cur.getBoundingClientRect();
        if (rect.width <= 1 && rect.height <= 1 && cs.overflow === "hidden")
          return true;
        if (
          cur.tagName === "DETAILS" &&
          !(cur as HTMLDetailsElement).open &&
          el !== cur &&
          !el.closest("summary")
        )
          return true;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width === 0 || rect.height === 0;
    }

    function bgChain(el: Element | null): string[] {
      const chain: string[] = [];
      let cur: Element | null = el;
      while (cur) {
        chain.push(getComputedStyle(cur).backgroundColor);
        cur = cur.parentElement;
      }
      return chain;
    }

    function directTextOf(el: Element): string {
      let text = "";
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
      }
      return text.trim();
    }

    function visibleBorderColorsOf(cs: CSSStyleDeclaration): string[] {
      const sides: ReadonlyArray<[string, string, string]> = [
        [cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
        [cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
        [cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
        [cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
      ];
      const colors: string[] = [];
      for (const [widthText, style, color] of sides) {
        const width = Number.parseFloat(widthText) || 0;
        if (width >= 1 && style !== "none" && style !== "hidden") {
          colors.push(color);
        }
      }
      return colors;
    }

    function collectControl(
      el: Element,
      cs: CSSStyleDeclaration,
      selector: string,
    ): RawControlSample | null {
      if (!el.matches(CONTROL_SELECTOR)) return null;
      return {
        selector,
        text: (el.textContent ?? "").trim().slice(0, 60),
        fill: cs.backgroundColor,
        visibleBorderColors: visibleBorderColorsOf(cs),
        parentBgChain: bgChain(el.parentElement),
      };
    }

    const texts: RawTextSample[] = [];
    const controls: RawControlSample[] = [];

    for (const el of document.querySelectorAll("body *")) {
      if (isHidden(el) || el.closest(".sr-only")) continue;
      const cs = getComputedStyle(el);
      const selector = describeEl(el);
      const directText = directTextOf(el);
      if (directText.length > 0) {
        texts.push({
          selector,
          text: directText.slice(0, 60),
          fg: cs.color,
          bgChain: bgChain(el),
          fontSize: Number.parseFloat(cs.fontSize) || 14,
          fontWeight: Number.parseInt(cs.fontWeight, 10) || 400,
        });
      }
      const ctrl = collectControl(el, cs, selector);
      if (ctrl !== null) controls.push(ctrl);
    }

    return { textSamples: texts, controlSamples: controls };
  });

  const violations: ContrastViolation[] = [];
  for (const sample of textSamples) {
    const v = evaluateTextSample(sample);
    if (v !== null) violations.push(v);
  }
  let checkedControls = 0;
  for (const sample of controlSamples) {
    const res = evaluateControlSample(sample);
    if (!res.checked) continue;
    checkedControls += 1;
    if (res.violation !== null) violations.push(res.violation);
  }
  return {
    checkedText: textSamples.length,
    checkedControls,
    violations,
  };
}

/** Verifies the currently focused element has a visible focus outline (or non-resting ring). */
export async function inspectFocusedElement(
  page: Page,
): Promise<FocusIndicatorCheck | null> {
  const raw = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      return null;
    }
    const cs = getComputedStyle(el);
    const outlineWidth = Number.parseFloat(cs.outlineWidth) || 0;
    const hasOutlineStyle =
      cs.outlineStyle !== "none" &&
      cs.outlineStyle !== "hidden" &&
      outlineWidth >= 1;
    // Ignore resting selection shadows (e.g. `.relaySelected`) so focus visibility
    // cannot pass solely on an unfocused shadow.
    const hasFocusRingShadow =
      !el.classList.contains("relaySelected") &&
      cs.boxShadow !== "none" &&
      cs.boxShadow.trim() !== "";
    return {
      tag: el.tagName.toLowerCase(),
      text: (el.textContent ?? "").trim().slice(0, 80),
      hasOutlineStyle,
      hasFocusRingShadow,
      outlineStyle: cs.outlineStyle,
      outlineWidth,
      outlineColor: cs.outlineColor,
      boxShadow: cs.boxShadow,
    };
  });
  if (raw === null) return null;
  const parsedOutline = parseCssColor(raw.outlineColor);
  const hasVisibleOutline =
    raw.hasOutlineStyle && parsedOutline !== null && parsedOutline.a > 0;
  return {
    tag: raw.tag,
    text: raw.text,
    visible: hasVisibleOutline || raw.hasFocusRingShadow,
    outlineStyle: raw.outlineStyle,
    outlineWidth: raw.outlineWidth,
    outlineColor: raw.outlineColor,
    boxShadow: raw.boxShadow,
  };
}

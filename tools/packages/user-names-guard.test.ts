import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const APP_SRC = join(REPO_ROOT, "packages/app/src");

/** Server, front, protocol, and dispatcher files whose strings reach dashboard screens,
 * push notifications, browser error pages, or chat replies. */
const EXTRA_USER_TEXT_FILES = [
  "packages/hub/src/push/events.ts",
  "packages/hub/src/adapters/viewer/attempt-facts.ts",
  "packages/hub/src/adapters/viewer/work-rows.ts",
  "packages/hub/src/adapters/viewer/merge-facts.ts",
  "packages/hub/src/adapters/viewer/host-capacity.ts",
  "packages/hub/src/rollout/status.ts",
  "packages/hub/src/program/priorities-overview.ts",
  "packages/hub/src/core/viewer/shown-target.ts",
  "packages/hub/src/core/chat/bridge.ts",
  "packages/hub/src/core/chat/bridge-validate.ts",
  "packages/front/src/front.ts",
  "packages/protocol/src/publication-preview.ts",
  "packages/dispatcher/src/host/runner-choice.ts",
] as const;

const BANNED_WORD =
  /\b(relay|hub|hosts?|dispatchers?|runners?|front|stations?|lines?|harness)\b/i;

interface AllowRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

/** Short, explicit allow list for kept stored/contract/DOM/CSS values, ordinary
 * English uses of "line" (text/diff/CLI), and operator-facing lower-case "the hub"
 * permitted by ADR-0037. */
const ALLOW_LIST: readonly AllowRule[] = [
  {
    pattern:
      /^(?:jig-relay-(?:credentials|unlock|probe|pending-token|keep-view|keep-ended|outcomes|view|push|ready-badge|v1|token-issue\/|send\/)|jig-relay-|jig-relay\/credentials\/v1|relay-)$/,
    reason: "Browser storage, cache, lock, channel, and HKDF keys (ADR-0037).",
  },
  {
    pattern:
      /^(?:\/relay-build\/|\/relay\.html|\/relay\.js|X-Jig-Relay-Shell|x-jig-relay-shell|x-jig-host-capacity-reason|x-jig-hub-questions|x-jig-front-secret|x-forwarded-host)$/,
    reason: "Static asset routes and HTTP wire headers (ADR-0037).",
  },
  {
    pattern:
      /^(?:hub|hub-busy|hub-restored|hub-unadmitted|hub-unknown|host|host-silent|host\.capacity|dispatcher|earlier-line)$/,
    reason: "Protocol contract codes, scope names, and wire values (ADR-0037).",
  },
  {
    pattern:
      /^(?:relay|relay-nav|relay-main|#relay-main|relay-epics|relay-filters|relay-answer|hub-actions|hub-status|hub-reason-note|hub-answer|host-|host-card|host-cards|host-heading|host-section|host-results|host-bar|host-report|host-reports|eyebrow host-reports-title|facet-field host-filter|use-host|rollout-host|rollout-hosts|rq-host|rq-line rq-head eyebrow|rq-line work-row|inbox-line|merge-lines|detail-lines|trend-line|wr-thread-line)$/,
    reason: "Internal DOM IDs, CSS class names, and form control names.",
  },
  {
    pattern:
      /^(?:One (?:label|owner\/repo|name) per line|Use one line without control characters\.|Command line|Let the jig command line or a private tool read Jig as you\.|Changed lines ?|Lines changed | lines before |line|lines|Compare issue priority first, then total additions and deletions\. Unknown values sort last in each comparison\. Jig does not report waiting pickups, high-risk lines or the time a pull request has been ready yet, so they do not count\.)$/,
    reason:
      "Ordinary English line of text, diff lines, or command line (not factory line).",
  },
  {
    pattern: /^(?:<dir>: its `state`, or ~\/\.jig\/dispatcher\.)$/,
    reason: "Stored disk path under ~/.jig kept for compatibility (ADR-0037).",
  },
  {
    pattern:
      /^(?:This hub does not say which holds or stops are in force, so none can be released from here\. Update the hub first\.|Jig does not say which holds or stops are in force, so none can be released from here\. Ask whoever runs the hub to update it first\.|Not covered yet\. Jig has sent no agent’s question to this page\. Whoever runs the hub has to turn on agent questions first\.|Wait for its machine to reconnect and verify it, or ask whoever runs the hub to revoke the machine and resolve it with resolve-effect\.|Check the destination on GitHub or your tracker before resolving it on the hub with resolve-effect\.|GitHub gave no expiring token\. Ask whoever runs the hub to turn on expiring user tokens for the GitHub App\.|Jig could not confirm the Linear pickup label\. Check the configured label and the Linear key permissions on the hub\.|Jig takes no answers for now: one of its machines is not verified to keep agents away from this dashboard\. The question still waits\. Whoever runs the hub can add that machine to dashboardApprovalHosts\.|None since the hub started|The hub|Replace the hub with the package of |Move the next machine or the hub, up to )$/,
    reason: "Operator-facing text using lower-case 'the hub' (ADR-0037).",
  },
  {
    pattern:
      /^(?:<div id="relay"><\/div>|<script type="module" src="\.\/relay\.js"><\/script>)$/,
    reason: "HTML mount point ID and static bundle script path (ADR-0037).",
  },
  {
    pattern: /^(?:Relay build (?:file unavailable|not stored): )$/,
    reason:
      "Internal service worker exception messages not displayed to users.",
  },
];

function walkAppSource(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkAppSource(full, out);
    else if (
      /\.(ts|html|webmanifest)$/.test(entry) &&
      !entry.endsWith(".test.ts")
    )
      out.push(full);
  }
  return out;
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function hasBannedWord(value: string): boolean {
  if (BANNED_WORD.test(value)) return true;
  if (!value.includes("%")) return false;
  try {
    return BANNED_WORD.test(decodeURIComponent(value));
  } catch {
    return false;
  }
}

function isAllowed(text: string): boolean {
  return ALLOW_LIST.some(({ pattern }) => pattern.test(text));
}

function scanTs(file: string, rel: string, text: string, out: Finding[]): void {
  const { program } = parseSync(file, text);
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if (
      record.type === "ImportDeclaration" ||
      record.type === "ExportNamedDeclaration" ||
      record.type === "ExportAllDeclaration"
    ) {
      for (const [key, value] of Object.entries(record)) {
        if (key !== "source") visit(value);
      }
      return;
    }
    if (record.type === "Literal" && typeof record.value === "string") {
      const value = record.value;
      if (hasBannedWord(value) && !isAllowed(value)) {
        out.push({
          file: rel,
          line: lineOf(text, record.start as number),
          text: value,
        });
      }
      return;
    }
    if (record.type === "TemplateElement") {
      const cooked = (record.value as { cooked?: string; raw?: string })
        ?.cooked;
      const value = cooked ?? "";
      if (hasBannedWord(value) && !isAllowed(value)) {
        out.push({
          file: rel,
          line: lineOf(text, record.start as number),
          text: value,
        });
      }
      return;
    }
    for (const [key, value] of Object.entries(record)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value);
    }
  };
  visit(program);
}

function scanTextLines(rel: string, text: string, out: Finding[]): void {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? "";
    if (!trimmed) continue;
    if (BANNED_WORD.test(trimmed) && !isAllowed(trimmed)) {
      out.push({ file: rel, line: i + 1, text: trimmed });
    }
  }
}

describe("ADR-0037 user-facing names guard", () => {
  test("dashboard, notification, and user-facing strings avoid banned internal names", () => {
    const files = [
      ...walkAppSource(APP_SRC),
      ...EXTRA_USER_TEXT_FILES.map((rel) => join(REPO_ROOT, rel)),
    ].sort();
    const findings: Finding[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      const text = readFileSync(file, "utf8");
      if (file.endsWith(".ts")) scanTs(file, rel, text, findings);
      else scanTextLines(rel, text, findings);
    }
    expect(findings).toEqual([]);
  });

  test("manifest and HTML expose Jig to installed app users", () => {
    const manifest = JSON.parse(
      readFileSync(join(APP_SRC, "manifest.webmanifest"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest.name).toBe("Jig");
    expect(manifest.short_name).toBe("Jig");
    expect(String(manifest.description)).not.toMatch(/\b(relay|hub)\b/i);

    const html = readFileSync(join(APP_SRC, "relay.html"), "utf8");
    expect(html).toContain("<title>Jig</title>");
    expect(html).toContain(
      '<meta name="apple-mobile-web-app-title" content="Jig">',
    );
    expect(html).not.toMatch(/<noscript>.*\b(?:relay|hub)\b.*<\/noscript>/i);
  });
});

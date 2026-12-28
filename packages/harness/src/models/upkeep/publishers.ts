// Scope: the public publisher reads used by the daily model check. Each
// extractor is tied to the source's list or lifecycle fields. An unfamiliar
// layout is an unavailable reading.
import { CODEX_RUNTIME } from "../../../../../plugin/shared/agent-harness/port.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { isCalendarDate } from "../../../../../plugin/shared/time.ts";
import type { ModelEvidence, Observation } from "./check.ts";

export type Publisher = Pick<
  Observation,
  "source" | "maker" | "supplier" | "coverage" | "onlyModel" | "partial"
> & {
  readonly parse: (body: string) => readonly ModelEvidence[] | null;
};

export const MODEL_ID = /^[a-z0-9][a-z0-9._:/@+-]{0,127}$/i;

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const dateParts =
  /^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?) (\d{1,2}), (\d{4})$/;

export function calendarDate(raw: string): string | undefined {
  const clean = raw.replaceAll("**", "").trim();
  const named = dateParts.exec(clean);
  const iso = named
    ? `${named[3]}-${String(months.indexOf(named[1]?.slice(0, 3) ?? "") + 1).padStart(2, "0")}-${named[2]?.padStart(2, "0")}`
    : clean;
  return isCalendarDate(iso) ? iso : undefined;
}

function idsInCode(text: string): string[] {
  return [...text.matchAll(/`([a-z0-9][a-z0-9._:/@+-]{0,127})`/gi)].map(
    (match) => match[1] ?? "",
  );
}

function markdownRows(body: string): string[][] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1)
        .map((cell) => cell.trim()),
    );
}

function noticeRows(
  section: string,
  dateHeader: string,
  idsHeader: string,
): string[][] | null {
  const lines = section
    .trimEnd()
    .split("\n")
    .map((line) => line.trim());
  const heading = lines.findIndex((line) => {
    const [row] = markdownRows(line);
    return row?.[0] === dateHeader && row[1] === idsHeader;
  });
  const separator = markdownRows(lines[heading + 1] ?? "")[0];
  if (
    heading < 0 ||
    !separator?.every((cell) => cell === "" || /^:?-+:?$/.test(cell))
  )
    return null;
  let end = heading + 2;
  while (lines[end]?.startsWith("|")) end++;
  const tail = lines.slice(end);
  if (tail.some((line) => line.includes("|"))) return null;
  if (end === heading + 2 && tail.some(Boolean)) return null;
  return markdownRows(lines.slice(heading + 2, end).join("\n"));
}

interface HtmlRow {
  readonly cells: string[];
  headingSpan?: number;
}

function htmlTables(body: string): HtmlRow[][] {
  const tables: HtmlRow[][] = [];
  let activeTable: HtmlRow[] | undefined;
  let activeRow: HtmlRow | undefined;
  let activeCell: string[] | undefined;
  new HTMLRewriter()
    .on("table", {
      element(element) {
        const previous = activeTable;
        const table: HtmlRow[] = [];
        activeTable = table;
        tables.push(table);
        element.onEndTag(() => {
          activeTable = previous;
        });
      },
    })
    .on("table tr", {
      element(element) {
        const previous = activeRow;
        const row: HtmlRow = { cells: [] };
        activeRow = row;
        activeTable?.push(row);
        element.onEndTag(() => {
          activeRow = previous;
        });
      },
    })
    .on("tr > td, tr > th", {
      element(element) {
        const previous = activeCell;
        const row = activeRow;
        const cell: string[] = [];
        if (row && element.tagName === "th")
          row.headingSpan = Number(element.getAttribute("colspan"));
        activeCell = cell;
        element.onEndTag(() => {
          row?.cells.push(cell.join("").trim());
          activeCell = previous;
        });
      },
      text(chunk) {
        activeCell?.push(chunk.text);
      },
    })
    .transform(body);
  return tables;
}

function htmlRows(body: string): string[][] {
  return htmlTables(body).flatMap((table) => table.map(({ cells }) => cells));
}

function models(ids: readonly string[]): ModelEvidence[] {
  return ids.filter((id) => MODEL_ID.test(id)).map((model) => ({ model }));
}

function dated(ids: readonly string[], raw: string): ModelEvidence[] {
  const retiresOn = calendarDate(raw);
  return models(ids).map((entry) =>
    retiresOn === undefined ? entry : { ...entry, retiresOn },
  );
}

function claudeLifecycle(body: string): ModelEvidence[] | null {
  const rows = markdownRows(
    body.split("## Model status")[1]?.split("\n## ")[0] ?? "",
  );
  if (
    !rows.some(
      ([model, , , date]) =>
        model === "API model name" && date?.includes("retirement"),
    )
  )
    return null;
  const entries = rows.flatMap(([model, status, , date]) =>
    model?.startsWith("claude-") && status
      ? dated(
          [model],
          status === "Deprecated" || status === "Retired" ? (date ?? "") : "",
        )
      : [],
  );
  return entries.length > 0 ? entries : null;
}

function openaiLifecycle(body: string): ModelEvidence[] | null {
  const section = body.split("## Upcoming deprecations")[1]?.split("\n## ")[0];
  if (section === undefined) return null;
  if (/^\s*No upcoming (?:model )?deprecations[.!]?\s*$/i.test(section))
    return [];
  const rows = noticeRows(section, "Shutdown date", "Affected model");
  if (rows === null) return null;
  const entries: ModelEvidence[] = [];
  for (const [date = "", model = "", status] of rows) {
    const ids = idsInCode(model);
    if (!calendarDate(date) || ids.length === 0 || status !== "Deprecated")
      return null;
    entries.push(...dated(ids, date));
  }
  return entries;
}

function geminiDate(
  stated: string,
  provisional: boolean,
): string | null | undefined {
  if (/^(?:N\/A|No shutdown date announced)$/i.test(stated)) return undefined;
  const confirmed = /^(?:confirmed|scheduled(?: for)?)[: ]+(.+)$/i.exec(
    stated,
  )?.[1];
  const date = calendarDate(confirmed ?? stated);
  if (date === undefined) return null;
  // The publisher's policy treats bare dates as earliest possible.
  return provisional && confirmed === undefined ? undefined : date;
}

function geminiDataRows(
  rows: readonly string[][],
  shutdownColumn: number,
  provisional: boolean,
): ModelEvidence[] | null {
  const result: ModelEvidence[] = [];
  for (const cells of rows) {
    const model = cells[0] ?? "";
    const ids = MODEL_ID.test(model) ? [model] : idsInCode(model);
    const stated = cells[shutdownColumn];
    if (ids.length === 0 || !stated) return null;
    const retiresOn = geminiDate(stated, provisional);
    if (retiresOn === null) return null;
    result.push(
      ...ids.map((model) =>
        retiresOn === undefined ? { model } : { model, retiresOn },
      ),
    );
  }
  return result;
}

function geminiTable(
  rows: readonly HtmlRow[],
  provisional: boolean,
): ModelEvidence[] | null {
  const heading = rows.findIndex(
    ({ cells }) =>
      (cells[0] === "Model" || cells[0] === "Agent") &&
      cells.includes("Shutdown date"),
  );
  const columns = rows[heading]?.cells;
  if (columns === undefined) return null;
  const grouping = ({ cells, headingSpan }: HtmlRow) =>
    cells.length === 1 && headingSpan === columns.length;
  if (!rows.slice(0, heading).every(grouping)) return null;
  const data = rows
    .slice(heading + 1)
    .filter((row) => !grouping(row))
    .map(({ cells }) => cells);
  const notices = geminiDataRows(
    data,
    columns.indexOf("Shutdown date"),
    provisional,
  );
  return columns[0] === "Agent" && notices !== null ? [] : notices;
}

function geminiLifecycle(body: string): ModelEvidence[] | null {
  const clean = body
    .replace(/^> ?/gm, "")
    .replaceAll("*", "")
    .replace(/\s+/g, " ");
  const provisional =
    /\bshutdown dates\b[^.!?]{0,150}\bearliest possible\b/i.test(clean);
  const result: ModelEvidence[] = [];
  for (const rows of htmlTables(body)) {
    const notices = geminiTable(rows, provisional);
    if (notices === null) return null;
    result.push(...notices);
  }
  return result.length > 0 ? result : null;
}

const makerNames: Readonly<Record<string, string>> = {
  alibaba: "Alibaba",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  google: "Google",
  minimax: "MiniMax",
  moonshotai: "Moonshot AI",
  openai: "OpenAI",
  stepfun: "StepFun",
  zhipuai: "Z.ai",
};

function goModels(body: string): ModelEvidence[] {
  const answer: unknown = JSON.parse(body);
  if (!isRecord(answer) || !Array.isArray(answer.data)) return [];
  return answer.data.flatMap((row: unknown) => {
    if (!isRecord(row) || typeof row.id !== "string" || !MODEL_ID.test(row.id))
      return [];
    const key =
      typeof row.canonical_id === "string"
        ? row.canonical_id.split("/")[0]
        : undefined;
    const maker =
      key !== undefined && MODEL_ID.test(key)
        ? Object.hasOwn(makerNames, key)
          ? makerNames[key]
          : key
        : "Unknown";
    return [{ model: `opencode-go/${row.id}`, maker: maker ?? "Unknown" }];
  });
}

function antigravityList(body: string): ModelEvidence[] {
  if (!body.includes("CLI / API Identifier")) return [];
  return models(
    htmlRows(body)
      .map(([, id]) => id ?? "")
      .filter((id) => id.startsWith("gemini-")),
  );
}

function deepseekLifecycle(body: string): ModelEvidence[] | null {
  const paragraphs: string[] = [];
  let active: string[] = [];
  new HTMLRewriter()
    .on("p", {
      element(element) {
        active = [];
        element.onEndTag(() => {
          paragraphs.push(active.join("").replace(/\s+/g, " ").trim());
        });
      },
      text(chunk) {
        active.push(chunk.text);
      },
    })
    .transform(body);

  const entries: ModelEvidence[] = [];
  for (const paragraph of paragraphs) {
    if (
      !/\bmodels?\b/i.test(paragraph) ||
      !/\b(?:will|scheduled|planned)\b[^.]{0,80}(?:retir|deprecat|discontinu|shut down)/i.test(
        paragraph,
      )
    )
      continue;
    const notice =
      /^The .+ API model names, ([a-z0-9 ,._-]+), will be discontinued [^.!?]+?\((\d{4}-\d{2}-\d{2})\)/.exec(
        paragraph,
      );
    if (notice === null) return null;
    entries.push(
      ...dated((notice[1] ?? "").split(/,? and |, */), notice[2] ?? ""),
    );
  }
  return entries.length > 0 ? entries : null;
}

function qwenModels(ids: string, retiresOn: string): ModelEvidence[] | null {
  const entries: ModelEvidence[] = [];
  for (const raw of ids.split(",")) {
    const id = raw.replaceAll("\\_", "_").trim();
    const regional =
      /^([a-z0-9._:/@+-]+) \(([a-z0-9 ()-]{1,100} only)\)(?:<span id="[a-z0-9-]+" \/>)*$/i.exec(
        id,
      );
    const model = regional?.[1] ?? id;
    if (!MODEL_ID.test(model)) return null;
    if (!/^(?:qwen|tongyi)/.test(model)) continue;
    const retirementScope = regional?.[2];
    entries.push({
      model,
      retiresOn,
      ...(retirementScope === undefined ? {} : { retirementScope }),
    });
  }
  return entries;
}

function qwenLifecycle(body: string): ModelEvidence[] | null {
  const section = body
    .split("## Models scheduled for retirement")[1]
    ?.split("</div>")[0];
  if (section === undefined) return null;
  const rows = noticeRows(section, "Date", "Model IDs");
  if (rows === null) return null;
  const entries: ModelEvidence[] = [];
  for (const [label = "", ids = ""] of rows) {
    const date = /className="retirement-date">([A-Za-z]+ \d{1,2}, \d{4})/.exec(
      label,
    )?.[1];
    const retirement = date === undefined ? undefined : calendarDate(date);
    if (!retirement) return null;
    const models = qwenModels(ids, retirement);
    if (models === null) return null;
    entries.push(...models);
  }
  return entries;
}

function firstColumnModels(body: string, prefix: string): ModelEvidence[] {
  return models(
    markdownRows(body)
      .map(([id]) => (id ?? "").replaceAll("`", ""))
      .filter((id) => id.startsWith(prefix)),
  );
}

function publisher(
  maker: string,
  supplier: string,
  source: string,
  coverage: Observation["coverage"],
  parse: Publisher["parse"],
  scope?: Pick<Observation, "onlyModel" | "partial">,
): Publisher {
  return { maker, supplier, source, coverage, parse, ...scope };
}

// Budget ceiling: one bounded GET for each of these fixed readings, with
// validators for unchanged pages. Separate suppliers cannot inherit an API
// retirement just because they serve a similarly named model.
export const PUBLISHERS: readonly Publisher[] = [
  publisher(
    "Anthropic",
    "anthropic",
    "https://platform.claude.com/docs/en/models/overview.md",
    "model-list",
    (body) =>
      models(
        markdownRows(body)
          .filter(([field]) => field === "Claude API ID")
          .flatMap((cells) => cells.slice(1).flatMap(idsInCode)),
      ),
  ),
  publisher(
    "Anthropic",
    "anthropic",
    "https://platform.claude.com/docs/en/about-claude/model-deprecations.md",
    "lifecycle",
    claudeLifecycle,
  ),
  publisher(
    "OpenAI",
    "openai",
    "https://developers.openai.com/api/docs/models/all.md",
    "model-list",
    (body) =>
      models(
        Array.from(
          (body.split("## Deprecated models")[0] ?? "").matchAll(
            /\]\(\/api\/docs\/models\/([a-z0-9.-]+)\.md\)/g,
          ),
          (match) => match[1] ?? "",
        ),
      ),
  ),
  publisher(
    "OpenAI",
    "openai",
    "https://developers.openai.com/api/docs/deprecations.md",
    "lifecycle",
    openaiLifecycle,
  ),
  publisher(
    "OpenAI",
    CODEX_RUNTIME,
    "https://learn.chatgpt.com/docs/models.md",
    "model-list",
    (body) =>
      models(
        Array.from(
          body.matchAll(/^ {2}slug="([a-z0-9.-]+)"$/gm),
          (match) => match[1] ?? "",
        ),
      ),
  ),
  publisher(
    "Google",
    "gemini-api",
    "https://aistudio.google.com/docs/models.md",
    "model-list",
    (body) =>
      models(
        Array.from(
          body.matchAll(/\*Model code\* `([a-z0-9.-]+)`/g),
          (match) => match[1] ?? "",
        ),
      ),
  ),
  publisher(
    "Google",
    "gemini-api",
    "https://aistudio.google.com/docs/deprecations.md",
    "lifecycle",
    geminiLifecycle,
    { partial: true },
  ),
  publisher(
    "Google",
    "google",
    "https://antigravity.google/docs/business/models/",
    "model-list",
    antigravityList,
  ),
  publisher(
    "OpenCode",
    "opencode-go",
    "https://opencode.ai/inference/go/v1/models",
    "model-list",
    goModels,
  ),
  publisher(
    "DeepSeek",
    "deepseek",
    "https://api-docs.deepseek.com/quick_start/pricing/",
    "model-list",
    (body) =>
      models(
        (htmlRows(body).find(([label]) => label === "MODEL") ?? []).slice(1),
      ),
  ),
  publisher(
    "DeepSeek",
    "deepseek",
    "https://api-docs.deepseek.com/updates/",
    "lifecycle",
    deepseekLifecycle,
    { partial: true },
  ),
  publisher(
    "MiniMax",
    "minimax",
    "https://platform.minimax.io/docs/api-reference/text-openai-api.md",
    "model-list",
    (body) =>
      models(
        htmlRows(body)
          .map(([id]) => id ?? "")
          .filter((id) => id.startsWith("MiniMax-")),
      ),
  ),
  publisher(
    "Moonshot AI",
    "moonshot",
    "https://platform.kimi.ai/docs/models.md",
    "model-list",
    (body) =>
      firstColumnModels(body.split("## Deprecated Models")[0] ?? "", "kimi-"),
  ),
  publisher(
    "Alibaba",
    "alibaba",
    "https://docs.bailian.console.aliyun.com/en/model-studio/model-list-text-generation.md",
    "model-list",
    (body) =>
      models(
        Array.from(
          body.matchAll(
            /^- \[((?:qwen|tongyi)-?[a-z0-9.-]+)\]\(\/en\/model-studio\//gm,
          ),
          (match) => match[1] ?? "",
        ),
      ),
  ),
  publisher(
    "Alibaba",
    "alibaba",
    "https://docs.bailian.console.aliyun.com/en/model-studio/model-depreciation.md",
    "lifecycle",
    qwenLifecycle,
  ),
  publisher(
    "StepFun",
    "stepfun",
    "https://platform.stepfun.com/docs/zh/guides/pricing/details.md",
    "model-list",
    (body) => firstColumnModels(body, "step"),
  ),
  publisher(
    "StepFun",
    "step-plan",
    "https://platform.stepfun.com/docs/zh/announcements/step-5-preview-retirement.md",
    "lifecycle",
    (body) => {
      const rows = markdownRows(body);
      const date = rows.find(([heading]) => heading === "下线时间")?.[1];
      const scope = rows.find(([heading]) => heading === "涉及范围")?.[1];
      const parts = /^(\d{4}) 年 (\d{1,2}) 月 (\d{1,2}) 日/.exec(date ?? "");
      if (!parts || !scope?.startsWith("Step Plan")) return null;
      const [, year, month = "", day = ""] = parts;
      return dated(
        idsInCode(scope),
        `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
      );
    },
    { onlyModel: "step-5-preview" },
  ),
  publisher(
    "Z.ai",
    "zai",
    "https://docs.z.ai/guides/overview/pricing.md",
    "model-list",
    (body) => firstColumnModels(body, "GLM-"),
  ),
];

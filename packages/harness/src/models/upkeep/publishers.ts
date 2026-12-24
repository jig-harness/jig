// Scope: the public publisher reads used by the daily model check. Each
// extractor is tied to the source's list or lifecycle fields. An unfamiliar
// layout is an unavailable reading.
import { CODEX_RUNTIME } from "../../../../../plugin/shared/agent-harness/port.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import type { ModelEvidence, Observation } from "./check.ts";

export type Publisher = Pick<
  Observation,
  "source" | "maker" | "supplier" | "coverage" | "onlyModel"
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  try {
    return Temporal.PlainDate.from(iso).toString();
  } catch (error) {
    swallow(error, "an impossible publisher date is not a retirement date");
    return undefined;
  }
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

function htmlRows(body: string): string[][] {
  return Array.from(
    body.matchAll(/<tr(?:\s[^>]*)?>([\s\S]*?)<\/tr>/gi),
    (row) =>
      Array.from(
        (row[1] ?? "").matchAll(/<t[dh](?:\s[^>]*)?>([\s\S]*?)<\/t[dh]>/gi),
        (cell) => (cell[1] ?? "").replace(/<[^>]*>/g, "").trim(),
      ),
  );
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
  return rows.flatMap(([model, status, , date]) =>
    model?.startsWith("claude-") && status
      ? dated(
          [model],
          status === "Deprecated" || status === "Retired" ? (date ?? "") : "",
        )
      : [],
  );
}

function openaiLifecycle(body: string): ModelEvidence[] | null {
  const section = body.split("## Upcoming deprecations")[1]?.split("\n## ")[0];
  if (section === undefined) return null;
  if (/^\s*No upcoming (?:model )?deprecations[.!]?\s*$/i.test(section))
    return [];
  const rows = markdownRows(section);
  if (
    !rows.some(
      ([date, model]) => date === "Shutdown date" && model === "Affected model",
    )
  )
    return null;
  return rows.flatMap(([date, model, status]) => {
    if (!date || !model || status !== "Deprecated") return [];
    return dated(idsInCode(model), date);
  });
}

function geminiLifecycle(body: string): ModelEvidence[] | null {
  const result: ModelEvidence[] = [];
  const provisional =
    /shutdown dates listed in the table indicate the earliest possible dates/i.test(
      body.replace(/^> ?/gm, "").replaceAll("*", "").replace(/\s+/g, " "),
    );
  let recognized = false;
  let shutdownColumn = -1;
  for (const cells of htmlRows(body)) {
    if (cells[0] === "Model") {
      shutdownColumn = cells.indexOf("Shutdown date");
      recognized ||= shutdownColumn > 0;
    }
    const model = cells[0] ?? "";
    if (!model.startsWith("`") || shutdownColumn < 1) continue;
    const stated = cells[shutdownColumn] ?? "";
    const confirmed = /^(?:confirmed|scheduled(?: for)?)[: ]+(.+)$/i.exec(
      stated,
    )?.[1];
    // The page says bare dates are earliest possible. Explicitly confirmed
    // dates in individual rows can still provide an announced cutoff.
    result.push(
      ...dated(idsInCode(model), confirmed ?? (provisional ? "" : stated)),
    );
  }
  return recognized ? result : null;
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
  const notice =
    /<p>The [^<]+ API model names, ((?:<code>[^<>]+<\/code>|[, ]|and)+), will be discontinued [^<.]*?\((\d{4}-\d{2}-\d{2})\)/g;
  if (!body.includes("Change Log") || !body.includes("Date: ")) return null;
  return Array.from(body.matchAll(notice), (match) =>
    dated(
      Array.from(
        (match[1] ?? "").matchAll(/<code>([^<>]+)<\/code>/g),
        (id) => id[1] ?? "",
      ),
      match[2] ?? "",
    ),
  ).flat();
}

function qwenLifecycle(body: string): ModelEvidence[] | null {
  const section = body
    .split("## Models scheduled for retirement")[1]
    ?.split("</div>")[0];
  if (section === undefined) return null;
  const rows = markdownRows(section);
  if (!rows.some(([day, ids]) => day === "Date" && ids === "Model IDs"))
    return null;
  return rows.flatMap(([label, ids]) => {
    const date = /className="retirement-date">([A-Za-z]+ \d{1,2}, \d{4})/.exec(
      label ?? "",
    )?.[1];
    if (!date || !ids) return [];
    return dated(
      ids
        .split(",")
        .map((id) => id.replaceAll("\\_", "_").trim())
        .filter((id) => /^(?:qwen|tongyi)/.test(id)),
      date,
    );
  });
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
  onlyModel?: string,
): Publisher {
  return {
    maker,
    supplier,
    source,
    coverage,
    parse,
    ...(onlyModel === undefined ? {} : { onlyModel }),
  };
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
    "step-5-preview",
  ),
  publisher(
    "Z.ai",
    "zai",
    "https://docs.z.ai/guides/overview/pricing.md",
    "model-list",
    (body) => firstColumnModels(body, "GLM-"),
  ),
];

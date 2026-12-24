// Scope: conditional, bounded public publisher reads. Cache only the facts
// extracted from a complete answer and the validator used to recheck them.
import { swallow } from "../../../../../plugin/shared/errors.ts";
import {
  type FailureClass,
  outboundFailure,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { ok } from "../../../../../plugin/shared/outcome.ts";
import {
  answerFailure,
  type HttpResult,
  readHttp,
} from "../../shared/outbound/http.ts";
import type { ModelEvidence, Observation } from "./check.ts";
import type { Publisher } from "./publishers.ts";

const BODY_LIMIT = 1024 * 1024;
const DEADLINE_MS = 8_000;
const ACCEPT = "text/markdown, application/json, text/html;q=0.9";

export interface PublisherRead {
  readonly attemptedOn: string;
  readonly etag: string | null;
  readonly observation: Observation;
}

function discard(body: ReadableStream | null): void {
  body?.cancel().catch(() => undefined);
}

async function bodyOf(response: Response): Promise<string | null> {
  if (Number(response.headers.get("content-length")) > BODY_LIMIT) {
    discard(response.body);
    return null;
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    for (
      let part = await reader.read();
      !part.done;
      part = await reader.read()
    ) {
      length += part.value.byteLength;
      if (length > BODY_LIMIT) {
        reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function parsedModels(
  parse: Publisher["parse"],
  body: string,
): ModelEvidence[] {
  try {
    const unique = new Map<string, ModelEvidence>();
    for (const model of parse(body)) {
      const key = JSON.stringify([model.maker, model.model]);
      const old = unique.get(key);
      if (
        old?.retiresOn &&
        model.retiresOn &&
        old.retiresOn !== model.retiresOn
      )
        return [];
      if (unique.size >= 2048) return [];
      if (old === undefined || model.retiresOn !== undefined)
        unique.set(key, model);
    }
    return [...unique.values()];
  } catch (error) {
    swallow(
      error,
      "a publisher parse failure leaves its last good observations stale",
    );
    return [];
  }
}

const failedRead = (code: FailureClass, reason: string): HttpResult<never> => ({
  ok: false,
  failure: outboundFailure(code, reason),
});

type Content = {
  readonly etag: string | null;
  readonly models: readonly ModelEvidence[];
};

async function readContent(
  source: Publisher,
  old: PublisherRead | undefined,
  response: Response,
  tookMs: number,
): Promise<HttpResult<Content>> {
  if (response.status === 304 && old?.etag) {
    discard(response.body);
    return ok({ etag: old.etag, models: old.observation.models });
  }
  const failure = answerFailure(
    { destination: source.supplier },
    response,
    tookMs,
  );
  if (failure !== null) {
    discard(response.body);
    return { ok: false, failure };
  }
  if (response.status !== 200) {
    discard(response.body);
    return failedRead("invalid", "expected a complete publisher response");
  }
  const body = await bodyOf(response);
  if (body === null)
    return failedRead("too-costly", "publisher response exceeded 1 MiB");
  const models = parsedModels(source.parse, body);
  if (models.length === 0)
    return failedRead(
      "invalid",
      "publisher response did not contain a recognized model list or lifecycle table",
    );
  const etag = response.headers.get("etag");
  return ok({ etag: etag && etag.length <= 512 ? etag : null, models });
}

export async function observePublisher(
  publisher: Publisher,
  day: string,
  previous: PublisherRead | undefined,
  fetchImpl?: typeof fetch,
): Promise<PublisherRead> {
  if (previous?.attemptedOn === day) return previous;
  const { parse: _parse, ...source } = publisher;
  const host = new URL(source.source).hostname;
  const old = previous?.observation;
  const answer = await readHttp(
    {
      system: `publisher:${host}`,
      operation: source.coverage,
      destination: source.supplier,
      url: source.source,
      headers: {
        Accept: ACCEPT,
        ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
      },
      timeoutMs: DEADLINE_MS,
      fetchImpl,
    },
    "public",
    (response, tookMs) => readContent(publisher, previous, response, tookMs),
  );
  if (answer.ok)
    return {
      attemptedOn: day,
      etag: answer.value.etag,
      observation: {
        ...source,
        observedOn: day,
        status: "fresh",
        models: answer.value.models,
      },
    };
  return {
    attemptedOn: day,
    etag: previous?.etag ?? null,
    observation: {
      ...source,
      observedOn: old?.observedOn ?? null,
      status: old?.observedOn ? "stale" : "unavailable",
      models: old?.models ?? [],
      failure: answer.failure.code,
    },
  };
}

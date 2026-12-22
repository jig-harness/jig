import { isJsonObject, viewerStatus } from "@jig/protocol/bindings/cli";
import { mcp, mcpTools, type Endpoint } from "@jig/protocol/bindings/mcp";
import {
  refuse,
  type ViewerAccess,
  type ViewerFailure,
  type ViewerResult,
} from "../core/viewer/ports.ts";
import { type HeaderFields, jsonResponse, viewerFailure } from "./responses.ts";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const latestVersion = versions[0];
const reasonUse =
  "The Hub keeps the reason to explain this request later. Its administrator can remove the text. Leave out passwords and personal details.";
const descriptions: Readonly<Record<string, string>> = {
  "host.capacity": "Read scoped host capacity.",
  "receipt.get": "Read a visible worker receipt for a work item.",
  "request.show": "Read the current status of an operator request.",
  "thread.get": "Read a visible work thread.",
  "viewer.snapshot": "Read a scoped snapshot of Work, Merge, Inbox or Health.",
  "work.hold": `Record a hold that blocks new work on a work item. An agent that is already running finishes, and nothing is published until the hold is released. ${reasonUse}`,
  "work.list": "List visible work with typed filters and paging.",
  "work.release": `Record a release of one hold or stop of a work item. Name it with holdId, from the holds of work.show. A release without holdId lifts nothing. ${reasonUse}`,
  "work.retry": `Record a request to re-evaluate a work item. Name the ended attempt with attempt, from the row of work.show. ${reasonUse}`,
  "work.show": "Read the evidence and related records for a work item.",
  "work.stop": `Record a stop that blocks new work on a work item until a person releases it. An agent that is already running is ended within about a minute. The scope attempt needs the attempt's number as attempt. ${reasonUse}`,
};

type Id = string | number | null;
type RequestId = NonNullable<Id>;
type Invoke = (
  endpoint: Endpoint,
  body: string,
) => Promise<ViewerResult<string>>;

function rpc(id: Id, fields: object, status = 200): Response {
  return jsonResponse(
    JSON.stringify({ jsonrpc: "2.0", id, ...fields }),
    status,
  );
}

function rpcError(id: Id, code: number, message: string, status = 400) {
  return rpc(id, { error: { code, message } }, status);
}

export function mcpError(
  failure: ViewerFailure,
  id: Id = null,
  headers?: HeaderFields,
): Response {
  const error = {
    code: -32000,
    message: failure.reason,
    data: viewerFailure(failure),
  };
  return jsonResponse(
    JSON.stringify({ jsonrpc: "2.0", id, error }),
    viewerStatus(failure.code),
    headers,
  );
}

function supported(value: unknown): value is (typeof versions)[number] {
  return versions.some((version) => value === version);
}

function toolsList(access: ViewerAccess) {
  return mcpTools.flatMap(({ name, route, inputSchema }) => {
    const needed = mcp.routes[route]?.capabilities ?? [];
    if (
      needed.length > 0 &&
      !needed.some((capability) =>
        access.capabilities.some((granted) => granted === capability),
      )
    )
      return [];
    return [{ name, inputSchema, description: descriptions[route] ?? route }];
  });
}

async function callTool(
  id: Id,
  params: unknown,
  invoke: Invoke,
): Promise<Response> {
  if (
    !isJsonObject(params) ||
    typeof params.name !== "string" ||
    (params.arguments !== undefined && !isJsonObject(params.arguments))
  )
    return rpcError(
      id,
      -32602,
      "A tool name and an argument object are required.",
    );
  const tool = mcpTools.find((candidate) => candidate.name === params.name);
  if (tool === undefined) return rpcError(id, -32602, "Unknown Hub tool.");
  const route = mcp.routes[tool.route];
  const endpoint = route?.endpoints.find(
    (candidate) => candidate.mcpTool === tool.name,
  );
  if (route === undefined || endpoint === undefined)
    return rpcError(id, -32602, "Unknown Hub tool.");
  const result = await invoke(
    endpoint,
    JSON.stringify({
      kind: route.name,
      v: route.version,
      id: crypto.randomUUID(),
      payload: params.arguments ?? {},
    }),
  );
  if (!result.ok) return mcpError(result, id);
  return rpc(id, {
    result: {
      structuredContent: JSON.parse(result.value),
      content: [{ type: "text", text: result.value }],
    },
  });
}

interface RpcRequest {
  id: RequestId;
  method: string;
  params: unknown;
}

function isRequestId(id: unknown): id is RequestId {
  return (
    (typeof id === "string" && id.length <= 256) ||
    (typeof id === "number" && Number.isSafeInteger(id))
  );
}

function notification(method: string): Response {
  if (
    method === "notifications/initialized" ||
    method === "notifications/cancelled"
  )
    return jsonResponse(null, 202);
  return mcpError(
    refuse("invalid-request", "The JSON-RPC request needs an ID."),
  );
}

function parseRequest(body: string): RpcRequest | Response {
  let request: unknown;
  try {
    request = JSON.parse(body);
  } catch {
    return rpcError(null, -32700, "The request is not JSON.");
  }
  if (
    !isJsonObject(request) ||
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string"
  )
    return rpcError(null, -32600, "Expected one JSON-RPC 2.0 request.");
  const { id, method, params } = request;
  if (id === undefined) return notification(method);
  if (!isRequestId(id))
    return rpcError(null, -32600, "Invalid JSON-RPC request ID.");
  return { id, method, params };
}

/** JSON responses on Streamable HTTP. Every call, including discovery, is authorized. */
export async function serveMcp(
  body: string,
  protocolVersion: string | null,
  access: ViewerAccess,
  invoke: Invoke,
): Promise<Response> {
  if (protocolVersion !== null && !supported(protocolVersion))
    return rpcError(null, -32600, "Unsupported MCP protocol version.");
  const parsed = parseRequest(body);
  if (parsed instanceof Response) return parsed;
  const { id, method, params } = parsed;
  switch (method) {
    case "initialize":
      if (!isJsonObject(params) || typeof params.protocolVersion !== "string")
        return rpcError(
          id,
          -32602,
          "The initializer needs a protocol version.",
        );
      return rpc(id, {
        result: {
          protocolVersion: supported(params.protocolVersion)
            ? params.protocolVersion
            : latestVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "Jig Hub", version: "1" },
        },
      });
    case "ping":
      return rpc(id, { result: {} });
    case "tools/list":
      if (
        params !== undefined &&
        (!isJsonObject(params) || params.cursor !== undefined)
      )
        return rpcError(
          id,
          -32602,
          "The Hub tool list has no continuation cursor.",
        );
      return rpc(id, { result: { tools: toolsList(access) } });
    case "tools/call":
      return callTool(id, params, invoke);
    default:
      return rpcError(id, -32601, "Unknown MCP method.", 404);
  }
}

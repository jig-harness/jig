/** The issue payloads the do-item fake Linear tracker serves. */

export const labels = (...names: string[]) =>
  JSON.stringify({
    pageInfo: { hasNextPage: false },
    nodes: names.map((name) => ({ name })),
  });

export const issueJson = (over: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    id: '"uuid-1"',
    identifier: '"ENG-1"',
    title: '"t"',
    description: "null",
    url: '"https://tracker.example/ENG-1"',
    updatedAt: '"2026-09-28T11:12:15.915Z"',
    archivedAt: "null",
    state: '{"name":"In Progress","type":"started"}',
    labels: labels(),
    priority: "0",
    parent: "null",
    children: '{"pageInfo":{"hasNextPage":false},"nodes":[]}',
    assignee: "null",
    project: "null",
    ...over,
  };
  const body = Object.entries(fields)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `"${k}":${v}`)
    .join(",");
  return `{"data":{"issue":{${body}}}}`;
};

export const children = (...nodes: string[]) =>
  `{"pageInfo":{"hasNextPage":false},"nodes":[${nodes.join(",")}]}`;
export const child = (id: string, state: string, childLabels?: string) =>
  `{"identifier":"${id}","title":"c","state":${state}${childLabels === undefined ? "" : `,"labels":${childLabels}`}}`;

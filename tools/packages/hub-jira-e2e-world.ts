// Scope: a real Hub, a stand-in Jira and a host whose attempts run as in
// production, for one Jira issue that is offered for pickup. The host is this
// process, or a child that ends itself at a chosen point.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SUPPORTED } from "../../packages/dispatcher/src/host/linear-claim.ts";
import { dispatchTarget } from "../../packages/hub/src/viewer/work-dispatch.ts";
import * as F from "./hub-jira-fixture.ts";
import { DEFAULT_ACTOR } from "./hub-jira-rules.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { PICKUP_LABEL } from "./hub-linear-fixture.ts";
import { REPO, REPO_ID } from "./hub-linear-e2e-fixture.ts";
import { openE2eWorld } from "./hub-linear-e2e-world.ts";

/** The switch is still off in the product: on only while a world is open, so
 * that other test files of the same process see it off. */
let worlds = 0;
function switchOn() {
  const supported = SUPPORTED as Set<string>;
  worlds += 1;
  supported.add("jira");
  return () => {
    worlds -= 1;
    if (worlds === 0) supported.delete("jira");
  };
}

export const ISSUE = "20001";
export const WORK_ID = `issue:${F.JIRA_INSTANCE}:${F.PROJECT_ID}:${ISSUE}`;
export const US = DEFAULT_ACTOR;
const WRITER = "invented-writer";
const SECOND = "invented-second-writer";
const now = () => Temporal.Now.instant().epochMilliseconds;

/** What a child does, and where it ends itself: at the nth of all its points,
 * which lie right before and right after each save and each write that it asks
 * of Jira or of the Hub. */
export interface ChildInput {
  readonly mode: "take" | "recover";
  readonly dir: string;
  readonly hostConfigFile: string;
  readonly killAt?: number | undefined;
}

/** Runs a host in a process of its own. Returns the points that it passed. */
export async function runChild(input: ChildInput) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "hub-jira-e2e-host.ts"),
      JSON.stringify(input),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const said = out.split("\n").filter(Boolean);
  const isKilled = child.signalCode === "SIGKILL";
  if (code !== 0 && !isKilled) throw new HubFixtureError(`${out}\n${err}`);
  return {
    isKilled,
    points: said.filter((line) => line.startsWith("point ")),
    events: said.filter((line) => line.startsWith("{")),
  };
}

export async function openJiraWorld(
  fields: Parameters<typeof F.jiraIssue>[2] = {},
  /** Which of the two sides have their settings for the Jira site. */
  settings = { hub: true, host: true },
) {
  await using setup = new AsyncDisposableStack();
  setup.defer(switchOn());
  /** Which account Jira sees behind a token. None: the consent has ended. */
  const accounts = new Map([
    [F.JIRA_TOKEN, "reader-1"],
    [WRITER, US.accountId],
    [SECOND, US.accountId],
  ]);
  /** Runs before each request of the host is let in. */
  const gate: { onRequest?: () => void } = {};
  const jira = setup.use(
    F.startStandInJira({
      writable: true,
      auth: {
        bearer: (header: string | null) => {
          const token = header?.replace("Bearer ", "") ?? "";
          if (token !== F.JIRA_TOKEN) gate.onRequest?.();
          const accountId = accounts.get(token);
          return accountId === undefined
            ? undefined
            : { accountId, scopes: ["read:jira-work", "write:jira-work"] };
        },
        answer: () => undefined,
      } as never,
    }),
  );
  jira.state.knownUsers.set(US.accountId, US);
  jira.state.nowMs = now;
  jira.put(F.jiraIssue(1, now(), fields));
  const file = (dir: string, name: string, token: string) => {
    const path = join(dir, name);
    writeFileSync(path, `${token}\n`, { mode: 0o600 });
    return path;
  };
  const world = setup.use(
    await openE2eWorld(false, [], {
      url: jira.url,
      partition: F.JIRA_PARTITION,
      projects: [JSON.stringify([F.JIRA_INSTANCE, F.PROJECT_ID])],
      sources: (dir) => {
        if (!settings.hub) return {};
        const { projects, ...config } = F.jiraConfig(
          file(dir, "jira-read", F.JIRA_TOKEN),
        );
        const [project] = Object.values(projects);
        return {
          jira: {
            ...config,
            projects: { [F.PROJECT_ID]: { ...project, repositoryId: REPO_ID } },
          },
        };
      },
      publisher: (dir) =>
        settings.host
          ? {
              jira: {
                [F.JIRA_INSTANCE]: {
                  tokenFile: file(dir, "jira-write", WRITER),
                  accountId: US.accountId,
                  api: new URL(jira.url).origin,
                  projects: {
                    [F.PROJECT_ID]: {
                      ...{ repository: REPO, inProgressStatus: "In Progress" },
                    },
                  },
                },
              },
            }
          : {},
    }),
  );
  const { storage, intake, dir, stateDir } = world;
  const read = async () => {
    await intake.issues?.refresher.refresh({
      partition: F.JIRA_PARTITION,
      target: JSON.stringify([F.PROJECT_ID, ISSUE]),
    });
  };
  const offer = async (hostId?: string) => {
    await read();
    await world.offerIssue(
      ...([F.JIRA_INSTANCE, F.PROJECT_ID, ISSUE, PICKUP_LABEL] as const),
      hostId,
    );
  };
  if (settings.hub) {
    await world.intake.bindings.bind(F.PROJECT_ID, "operator", REPO);
    await offer();
  }
  const writesOf = (by: (header: string | null) => boolean) =>
    jira.requests.flatMap(({ method, rawPath, body, authorization }) => {
      if (method === "GET" || !by(authorization)) return [];
      const said = JSON.parse(
        typeof body === "string" ? body || "{}" : JSON.stringify(body ?? {}),
      );
      const what = rawPath.split("/").at(-1);
      if (what === "assignee") return [said.accountId ? "assign" : "unassign"];
      if (what === "transitions") return [`move ${said.transition.id}`];
      return [method === "DELETE" ? "unmark" : "mark"];
    });
  const capture = join(dir, "worker-capture.json");
  const all = setup.move();
  return {
    ...world,
    jira,
    read,
    offer,
    gate,
    /** Ends the consent that the host's token stands for. */
    endConsent: () => accounts.delete(WRITER),
    /** Consents again: a new token in the host's file, for this account. */
    consent(accountId: string) {
      accounts.set("renewed", accountId);
      writeFileSync(join(stateDir, "jira-write"), "renewed\n");
    },
    /** Another dispatcher of the same Hub, for the same account with a token of
     * its own, so that the requests of the two can be told apart. */
    async addHost() {
      const host = await world.addHost("runner-two");
      const settings = readFileSync(host.publisherFile, "utf8");
      writeFileSync(
        host.publisherFile,
        settings.replace(
          join(stateDir, "jira-write"),
          file(host.dir, "jira-write", SECOND),
        ),
        { mode: 0o600 },
      );
      return {
        ...host,
        agentRan: () => existsSync(join(host.dir, "worker-capture.json")),
      };
    },
    /** What the second dispatcher has written. */
    secondWrites: () => writesOf((header) => header === `Bearer ${SECOND}`),
    /** Ends the lease of every attempt, as time would. */
    async lapse() {
      {
        using db = new Database(world.hub.config.databasePath, {
          readwrite: true,
        });
        db.run("UPDATE attempt SET expires_ms=1 WHERE terminal IS NULL");
      }
      await storage.lapseAttempts();
    },
    /** Writes to Jira, by what they do. */
    writes: () => writesOf(() => true),
    /** The assignee, the status and the number of comments now. */
    shown() {
      const issue = jira.issues.get(ISSUE);
      if (!issue) throw new HubFixtureError("The issue is gone");
      const { assignee, status } = issue.fields as {
        assignee: { accountId: string } | null;
        status: { name: string };
      };
      return [assignee?.accountId ?? null, status.name];
    },
    /** What the Hub has of the writes and the launch, by kind and end. */
    effects() {
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      return db
        .query("SELECT status FROM effect WHERE work_id=? ORDER BY 1")
        .values(WORK_ID)
        .flat();
    },
    comments: () =>
      jira.requests.filter(
        ({ method, rawPath }) =>
          method === "POST" && rawPath.endsWith("/comment"),
      ).length,
    work: () => storage.workItem(WORK_ID, [REPO_ID]),
    /** Why the Hub offers the issue to nobody now. */
    obstacle() {
      const source = intake.issues;
      const target = source && dispatchTarget(WORK_ID, source, storage);
      if (!target) return "not-a-target";
      const found = storage.offerObstacle(target.issue.work);
      return found && !found.ok ? found.code : undefined;
    },
    agentRan: () => existsSync(capture),
    snapshot: () => JSON.parse(readFileSync(capture, "utf8")).snapshot,
    [Symbol.asyncDispose]: () => all.disposeAsync(),
  };
}
export type JiraWorld = Awaited<ReturnType<typeof openJiraWorld>>;

/** What holds however and whenever a host ended. */
export function checkSettled(world: JiraWorld, at: string, isLapsed = false) {
  const writes = world.writes();
  // Nothing goes to Jira twice.
  expect({ at, writes }).toEqual({ at, writes: [...new Set(writes)] });
  const effects = world.effects();
  const isLocked = effects.some((state) =>
    /^possibly|running|escalated/.test(String(state)),
  );
  const isHeld = world.work()?.refusalHold !== undefined;
  const isFree = Bun.deepEquals(world.shown(), [null, "To Do"]);
  const marks = writes.filter((write) => write === "mark").length;
  const isMarked = marks > writes.filter((write) => write === "unmark").length;
  // An issue that still shows anything of the claim goes to nobody. After an
  // ended lease the Hub has closed the attempt, and the next claim sees to it.
  const isKept = (isFree && !isMarked) || isLocked || isHeld;
  if (!isLapsed) expect({ at, isKept }).toEqual({ at, isKept: true });
  return { isFree, isLocked, isHeld, isKept };
}

/** As many hosts as can run beside each other in a small runner. */
const LANES = 4;
export async function inLanes(
  points: readonly number[],
  one: (at: number) => Promise<void>,
) {
  const left = [...points];
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      for (let at = left.shift(); at !== undefined; at = left.shift())
        await one(at);
    }),
  );
}

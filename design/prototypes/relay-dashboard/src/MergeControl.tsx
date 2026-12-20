import { useLayoutEffect, useRef, useState } from "react";
import {
  CircleCheck,
  Clock3,
  ShieldAlert,
  GitMerge,
  Fingerprint,
} from "lucide-react";
import {
  canEnable,
  canRequest,
  line,
  labels,
  proof,
  pulls,
  type Entry,
  type Signal,
} from "./flow";
import { useDemo } from "./Demo";
import type { WorkItem } from "./shared";

export const head = (r: WorkItem, e: Entry) =>
  e.moved ? "d71c06a" : r.revision;
const byline = (e: Entry) =>
  e.auto ? "Switched on by " + e.by + "." : "Requested by " + e.by + ".";
export function statusText(r: WorkItem, e: Entry) {
  const sha = head(r, e);
  switch (e.phase) {
    case "ready":
      return "Merge check passed.";
    case "unchecked":
      return "An agent will check this commit. If it passes, it merges automatically.";
    case "checking":
      return `An agent is checking ${sha}. If it passes, it merges automatically. ${byline(e)}`;
    case "findings":
      return "Nothing merged. An agent will fix these problems. Check the next commit.";
    case "enabled":
    case "waiting": {
      const blockers: Record<number, string> = {
        79: "Waiting for a failed check and a conflict to be fixed.",
        48: "Waiting for the agent to fix a keyboard shortcut.",
        81: "Waiting for review.",
        46: "Waiting for a decision.",
        90: "Waiting for approval.",
      };
      const wait = e.moved
        ? "Waiting for checks on the new commit."
        : e.dependency
          ? "Waiting for checks to finish and #412 to merge first."
          : (blockers[r.issue] ?? "Waiting for checks to finish.");
      return (e.auto ? byline(e) + " " : "") + wait;
    }
    case "pushed":
      return `Kit pushed ${sha}. Nothing merged. Review the new commit before switching on again.`;
    case "restricted":
      return "This change now touches protected files. Read them before merging.";
    case "protected":
      return "Read the protected files before merging.";
    case "hold":
      return "A person must lift the hold before this can merge.";
    case "unknown":
      return "The merge may have been sent. Checking GitHub.";
    case "merged":
      return `GitHub confirmed ${r.issue === 83 ? "9f8e7d6" : "af1c" + r.pr}. Requested by ${e.by}.`;
    case "changed":
      return `Nothing merged. The commit changed from ${r.revision} to ${sha}. Review the new commit.`;
    case "queued":
      return (
        byline(e) +
        " Waiting for the previous merge. An agent will check this commit next."
      );
    case "recheck":
      return "The main branch changed. Waiting for fresh checks.";
    case "stale":
      return "Pine last reported 32 minutes ago. Wait for a new report.";
  }
}
function Branch({ id }: { id: number }) {
  const { board } = useDemo();
  const queue = line(board, id);
  if (!queue.includes(id) || queue.length < 2) return null;
  return (
    <section className="branch">
      <h3>One at a time into main</h3>
      <ol>
        {queue.map((n) => {
          const r = pulls.find((x) => x.issue === n);
          if (!r) return null;
          return (
            <li key={n}>
              <a href={"#merge/" + n}>
                #{r.pr} {r.title}
              </a>{" "}
              · {labels[board[n].phase]}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

type Prompt = { entry: Entry; tap: number; intent: Signal };
function Confirmation({
  r,
  prompt,
  close,
}: {
  r: WorkItem;
  prompt: Prompt;
  close: () => void;
}) {
  const { board, send, phone, locked, scene } = useDemo();
  const { intent, entry: e } = prompt;
  const ref = useRef<HTMLDialogElement>(null);
  const [read, ack] = useState(false);
  const [unlock, advance] = useState(false);
  const [simulate, simulatePush] = useState(false);
  const [tap, remember] = useState(prompt.tap);
  const pick = proof.find((p) => p.issue === r.issue);
  const protectedFiles =
    r.issue === 83 ? ["roles.ts", "policy.ts"] : ["policy.ts", "hints.ts"];
  const enabling = intent === "enable";
  const action = enabling
    ? "Merge when ready"
    : e.phase === "unchecked"
      ? "Check and merge"
      : "Merge";
  const moved = board[r.issue] !== e || locked || scene === "offline";
  const needsUnlock = useRef(phone).current || phone;
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    // Separate the next affirmative target from the last tap, even in a short viewport.
    const dialog = ref.current;
    if (!dialog) return;
    const footer = dialog.querySelector("footer");
    if (!footer) return;

    dialog.classList.remove("confirm-above");
    dialog.style.marginBlock = "";
    const overlaps = () => {
      const rect = footer.getBoundingClientRect();
      return tap >= rect.top - 36 && tap <= rect.bottom + 36;
    };
    if (needsUnlock && overlaps()) {
      dialog.style.marginBlock = "16px auto";
      if (overlaps()) dialog.style.marginBlock = "auto 16px";
      if (overlaps()) {
        dialog.style.marginBlock = "";
        dialog.classList.add("confirm-above");
      }
    }
    if (unlock)
      dialog.querySelector<HTMLButtonElement>("footer button")?.focus();
  }, [tap, unlock, needsUnlock]);
  function confirm(y: number) {
    if (needsUnlock && !unlock) {
      remember(y);
      advance(true);
      return;
    }
    send(r.issue, simulate ? "move" : intent);
    close();
  }
  return (
    <dialog
      className="merge-dialog"
      aria-labelledby="confirm-title"
      ref={ref}
      onCancel={close}
    >
      <div className="confirm-body">
        <span className="eyebrow">
          {r.repo} · Pull request #{r.pr}
        </span>
        <h2 id="confirm-title">
          {unlock ? "Unlock your phone" : action + "?"}
        </h2>
        <strong>{r.title}</strong>
        <p>
          <code>{head(r, e)}</code> into <code>main</code>
          {pick &&
            " · " +
              pick.files?.length +
              (pick.files?.length === 1 ? " file" : " files")}
        </p>
        {moved ? (
          <p role="alert">
            This request changed. Close this window and review it again.
          </p>
        ) : unlock ? (
          <section>
            <Fingerprint size={32} />
            <p>Use your fingerprint, face or passkey to allow this request.</p>
            <small>Demo only. No device unlock takes place.</small>
          </section>
        ) : (
          <>
            <p>
              {enabling
                ? "This merges automatically once it’s ready. Switch it off any time before the merge is sent."
                : statusText(r, e)}
            </p>
            {e.protected && (
              <section>
                <h3>Protected files</h3>
                <ul>
                  {protectedFiles.map((name) => (
                    <li key={name}>
                      <code>{name}</code>
                    </li>
                  ))}
                </ul>
                <label>
                  <input
                    type="checkbox"
                    checked={read}
                    onChange={(ev) => {
                      ack(ev.target.checked);
                      remember(ev.target.getBoundingClientRect().top);
                    }}
                  />{" "}
                  I’ve read these files
                </label>
              </section>
            )}
            {!enabling && (
              <label className="demo-push">
                <input
                  type="checkbox"
                  checked={simulate}
                  onChange={(ev) => {
                    simulatePush(ev.target.checked);
                    remember(ev.target.getBoundingClientRect().top);
                  }}
                />{" "}
                Demo only · Simulate a new commit
              </label>
            )}
          </>
        )}
      </div>
      <footer>
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        {!moved && (
          <button
            type="button"
            key={String(unlock)}
            className="btn primary"
            disabled={e.protected && !read}
            onClick={(ev) => confirm(ev.clientY)}
          >
            {unlock
              ? "Simulate unlock"
              : needsUnlock
                ? "Continue to unlock"
                : enabling
                  ? "Switch on"
                  : action}
          </button>
        )}
      </footer>
    </dialog>
  );
}

export function MergeControl({ r }: { r: WorkItem }) {
  const { board, scene, send, locked, phone } = useDemo();
  const [prompt, ask] = useState<Prompt>();
  const root = useRef<HTMLElement>(null);
  const id = r.issue,
    e = board[id];
  if (!e || scene === "empty") return null;
  const p = e.phase;
  const offline = scene === "offline";
  const request = canRequest(p);
  const enable = canEnable(p) && !e.protected;
  const stop = p === "checking" || p === "queued";
  const toggle = enable || (e.auto && (stop || p === "enabled"));
  const Icon =
    (e.protected && request) ||
    ["changed", "findings", "hold", "pushed"].includes(p)
      ? ShieldAlert
      : p === "merged"
        ? GitMerge
        : request
          ? CircleCheck
          : Clock3;
  const focus = () =>
    requestAnimationFrame(() => root.current?.focus({ preventScroll: true }));
  function act(intent: Signal, y: number) {
    if (
      intent === "request" ||
      intent === "acknowledge" ||
      (phone && intent === "enable")
    )
      ask({ intent, tap: y, entry: e });
    else {
      send(id, intent);
      focus();
    }
  }
  return (
    <section
      className="merge-control"
      data-active={stop || p === "enabled" ? "true" : undefined}
      tabIndex={-1}
      aria-label={"Merge for " + r.title}
      ref={root}
    >
      <div className="merge-status">
        <strong
          data-tone={
            Icon === ShieldAlert
              ? "amber"
              : request || p === "merged"
                ? "mint"
                : "blue"
          }
        >
          <Icon size={17} />
          {labels[p]}
        </strong>
        <p>{statusText(r, e)}</p>
        {p === "findings" && (
          <ul>
            <li>Guests can edit roles.</li>
            <li>Removed users keep access.</li>
          </ul>
        )}
      </div>

      {locked && (request || enable || p === "hold") && (
        <p>Use a computer to {p === "hold" ? "lift the hold" : "merge"}.</p>
      )}
      {request && !locked && (
        <button
          type="button"
          disabled={offline}
          className="btn primary"
          onClick={(ev) =>
            act(e.protected ? "acknowledge" : "request", ev.clientY)
          }
        >
          <GitMerge size={17} />
          {p === "unchecked" ? "Check and merge" : "Merge"}
        </button>
      )}
      {toggle && (!locked || e.auto) && (
        <button
          type="button"
          className="switch"
          role="switch"
          aria-label="Merge when ready"
          aria-checked={!!e.auto}
          disabled={offline}
          onClick={(ev) => act(e.auto ? "cancel" : "enable", ev.clientY)}
        >
          Merge when ready <span>{e.auto ? "On" : "Off"}</span>
          <i />
        </button>
      )}
      {stop && !e.auto && (
        <button
          type="button"
          className="btn"
          disabled={offline}
          onClick={() => act("cancel", 0)}
        >
          {p === "queued" ? "Cancel merge" : "Cancel check"}
        </button>
      )}
      {p === "hold" && !locked && (
        <button
          type="button"
          className="btn"
          disabled={offline}
          onClick={() => act("lift", 0)}
        >
          Lift hold
        </button>
      )}
      <Branch id={id} />
      {prompt && (
        <Confirmation
          r={r}
          prompt={prompt}
          close={() => {
            ask(undefined);
            focus();
          }}
        />
      )}
    </section>
  );
}

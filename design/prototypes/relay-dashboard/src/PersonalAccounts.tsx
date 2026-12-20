import Picker from "./Picker";
import { useState, useRef } from "react";
import {
  CircleCheck,
  CircleAlert,
  Plus,
  Unlink,
  KeyRound,
  Cpu,
} from "lucide-react";

const providers = ["OpenAI", "Anthropic"];
const initial = [
  {
    alias: "atlas",
    provider: "OpenAI",
    active: true,
    quota: "Quota available",
  },
  {
    alias: "harbor",
    provider: "Anthropic",
    active: false,
    quota: "Quota unknown",
  },
];
type Connection = (typeof initial)[number];
let current = initial;
export function resetPersonalAccounts() {
  current = initial;
}
type Choice =
  | { action: "Add" }
  | { action: "Reconnect" | "Remove"; account: Connection };

export default function PersonalAccounts() {
  const [accounts, setAccounts] = useState(current);
  const [choice, setChoice] = useState<Choice>({ action: "Add" });
  const [provider, setProvider] = useState(providers[0]);
  const [notice, setNotice] = useState("");
  const ref = useRef<HTMLDialogElement>(null);
  function open(next: Choice) {
    setChoice(next);
    setProvider(next.action === "Add" ? providers[0] : next.account.provider);
    ref.current?.showModal();
  }
  function apply() {
    if (choice.action === "Add") {
      const base = provider.toLowerCase();
      let n = 1;
      while (accounts.some((a) => a.alias === `${base}-${n}`)) n++;
      const alias = `${base}-${n}`;
      current = [
        ...accounts,
        { alias, provider, active: true, quota: "Quota unknown" },
      ];
      setNotice(`Connected ${alias}.`);
    } else {
      const target = choice.account;
      current =
        choice.action === "Remove"
          ? accounts.filter((a) => a !== target)
          : accounts.map((a) => (a === target ? { ...a, active: true } : a));
      setNotice(
        (choice.action === "Remove" ? "Removed " : "Reconnected ") +
          target.alias +
          ".",
      );
    }
    setAccounts(current);
    ref.current?.close();
  }
  const removing = choice.action === "Remove";
  return (
    <section className="personal">
      <div className="pa-head">
        <h2>Personal AI accounts</h2>
        <button
          type="button"
          className="pa-add"
          onClick={() => open({ action: "Add" })}
        >
          <Plus size={16} />
          Add account
        </button>
      </div>
      <p>Demo connections for AI work. Your Jig sign-in stays separate.</p>
      {accounts.map((a) => (
        <div key={a.alias} className="pa-row">
          <div className="pa-id">
            <Cpu size={18} />
            <div>
              <b>{a.alias}</b>
              <small>{a.provider}</small>
            </div>
          </div>
          <div className="pa-state">
            {a.active ? (
              <strong>
                <CircleCheck size={14} />
                Connected
              </strong>
            ) : (
              <strong className="pa-warning">
                <CircleAlert size={14} />
                Sign-in expired
              </strong>
            )}
            <small>{a.quota}</small>
          </div>
          <div className="pa-actions">
            {!a.active && (
              <button
                type="button"
                className="pa-retry"
                onClick={() => open({ action: "Reconnect", account: a })}
              >
                Reconnect
              </button>
            )}
            <button
              type="button"
              aria-label={`Remove ${a.alias}`}
              title={`Remove ${a.alias}`}
              onClick={() => open({ action: "Remove", account: a })}
            >
              <Unlink size={16} />
            </button>
          </div>
        </div>
      ))}
      {!accounts.length && <p>No personal AI accounts connected.</p>}
      <div role="status">{notice}</div>
      <dialog aria-labelledby="pa-title" className="pa-dialog" ref={ref}>
        <h2 id="pa-title">
          {choice.action === "Add"
            ? "Add AI account"
            : `${choice.action} ${choice.account.alias}?`}
        </h2>
        {choice.action === "Add" && (
          <div className="pa-provider">
            Provider
            <Picker
              aria-label="Provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
            >
              {providers.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </Picker>
          </div>
        )}
        <p>
          {removing
            ? "This removes the sample connection from Jig. Your provider account stays unchanged."
            : "This offline demo simulates sign-in. No password, API key or provider access is required."}
        </p>
        <div className="pa-actions">
          <button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className={removing ? "pa-remove" : "pa-add"}
            onClick={apply}
          >
            {removing ? (
              "Remove account"
            ) : (
              <>
                <KeyRound size={15} />
                Sign in with {provider}
              </>
            )}
          </button>
        </div>
      </dialog>
    </section>
  );
}

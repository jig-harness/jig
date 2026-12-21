import { useRepositories } from "./RepoControls";
import Picker from "./Picker";
import PersonalAccounts from "./PersonalAccounts";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  Clock3,
  KeyRound,
  Search,
  ShieldCheck,
  Layers3,
} from "lucide-react";
import { type Provider, id, initials, name } from "./Profile";

const repos: Record<string, string[]> = {
  fieldworks: [
    "core",
    "studio",
    "admin-console",
    "activity-feed",
    "api-client",
    "auth-service",
    "billing",
    "calendar",
    "cli",
    "docs",
    "email-templates",
    "forms",
    "identity",
    "imports",
    "jobs",
    "notifications",
    "web",
  ],
  northlake: [
    "analytics",
    "component-library",
    "data-export",
    "data-models",
    "design-tokens",
    "events",
    "gateway",
    "handbook",
    "icons",
    "ios",
    "search",
    "web-client",
  ],
  "tide-labs": [
    "accessibility",
    "automation",
    "build-tools",
    "cli",
    "docs",
    "editor",
    "extensions",
    "integration-tests",
    "mobile",
    "public-api",
    "release-tools",
    "sdk",
    "sync",
    "web",
  ],
};
const all = Object.entries(repos).flatMap(([owner, names]) =>
  names.map((repo) => ({ owner, repo })),
);
export function accessible(q: string, owner: string) {
  const key = q.toLowerCase().trim();
  return all.filter(
    (r) =>
      (!owner || r.owner === owner) && `${r.owner}/${r.repo}`.includes(key),
  );
}
export function Account({ provider }: { provider: Provider }) {
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    const media = matchMedia("(max-width:920px)");
    const update = () => setExpanded(!media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const managed = provider === "Managed";
  return (
    <section className="acct">
      <a href="#work" className="acct-back">
        <ArrowLeft size={16} />
        Back to Work
      </a>
      <h1>Account</h1>
      <div className="acct-grid">
        <aside>
          <header>
            <span className="avatar">{initials}</span>
            <div>
              <h2>{name}</h2>
              <p>@{id}</p>
            </div>
          </header>
          <button
            type="button"
            className="acct-details"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            Session and access <span>{expanded ? "−" : "+"}</span>
          </button>
          <div hidden={!expanded}>
            <section>
              <h3>Session</h3>
              <dl>
                <dt>
                  <KeyRound />
                  Signed in via
                </dt>
                <dd>
                  {managed
                    ? "Access gateway"
                    : provider === "Organization"
                      ? "Organization SSO"
                      : provider}
                </dd>
                <dt>
                  <Clock3 />
                  Session expiry
                </dt>
                <dd>{managed ? "Managed externally" : "In 42 minutes"}</dd>
              </dl>
              {managed && (
                <p>Sign out through your organization’s access gateway.</p>
              )}
            </section>
            <section>
              <h3>Access</h3>
              <dl>
                <dt>
                  <ShieldCheck />
                  Sample permissions
                </dt>
                <dd>View work, answer requests and submit simulated merges</dd>
                <dt>
                  <Layers3 />
                  Scope
                </dt>
                <dd>Visible work across dispatches</dd>
              </dl>
              <p>
                This demo uses a sample identity. You can’t change permissions
                here.
              </p>
            </section>
          </div>
        </aside>
        <div className="acct-content">
          <PersonalAccounts />
          <RepositoryList />
        </div>
      </div>
    </section>
  );
}

function RepositoryList() {
  const [query, search] = useState("");
  const [owner, choose] = useState("");
  const { prefs, row, dialog } = useRepositories();
  const [removed, showRemoved] = useState(false);
  const visible = accessible(query, owner).filter(
    (r) => prefs.hidden.includes(`${r.owner}/${r.repo}`) === removed,
  );
  const count = removed
    ? prefs.hidden.length
    : all.length - prefs.hidden.length;
  return (
    <div className="acct-list">
      <h2>Repositories</h2>
      <p>
        Your pickups are on unless marked paused. Changes to your list and
        pickups are simulated.
      </p>
      {dialog}
      <div className="repo-tabs">
        <button
          type="button"
          aria-pressed={!removed}
          onClick={() => showRemoved(false)}
        >
          My list · {all.length - prefs.hidden.length}
        </button>
        <button
          type="button"
          aria-pressed={removed}
          onClick={() => showRemoved(true)}
        >
          Removed · {prefs.hidden.length}
        </button>
      </div>
      <div className="acct-tools">
        <label>
          <Search size={17} />
          <input
            aria-label="Search repositories"
            type="search"
            value={query}
            placeholder="Search repositories"
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <Picker
          aria-label="Repository owner"
          value={owner}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">All owners</option>
          {Object.keys(repos).map((o) => (
            <option key={o}>{o}</option>
          ))}
        </Picker>
      </div>
      <div className="acct-count">
        <span role="status">
          {visible.length} of {count}{" "}
          {count === 1 ? "repository" : "repositories"}
        </span>
        {(owner || query) && (
          <button
            type="button"
            onClick={() => {
              choose("");
              search("");
            }}
          >
            Reset filters
          </button>
        )}
      </div>
      {visible.length === 0 ? (
        <NoResults count={count} removed={removed} />
      ) : (
        Object.keys(repos).map((o) => {
          const matches = visible.filter((v) => v.owner === o);
          if (!matches.length) return null;
          return (
            <section key={o}>
              <h3>
                {o} <small>{matches.length}</small>
              </h3>
              <ul>{matches.map(({ repo }) => row(o, repo))}</ul>
            </section>
          );
        })
      )}
    </div>
  );
}
function NoResults({ count, removed }: { count: number; removed: boolean }) {
  const [title, detail] = count
    ? ["No matching repositories", "Try a different name or owner."]
    : removed
      ? ["No removed repositories", "Items you remove will appear here."]
      : ["Your list is empty", "Restore items from Removed."];
  return (
    <div className="acct-empty">
      <Search />
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  );
}

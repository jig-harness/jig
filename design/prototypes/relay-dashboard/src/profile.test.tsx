import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Profile, SignIn } from "./Profile";
test("managed sessions offer no fictitious logout", () => {
  const html = renderToStaticMarkup(
    <Profile provider="Managed" end={() => undefined} />,
  );
  expect(html).not.toContain("Sign out");
  expect(html).toContain("access gateway");
});
test("sample session controls distinguish provider and viewer", () => {
  const html = renderToStaticMarkup(
    <Profile provider="GitHub" end={() => undefined} />,
  );
  expect(html).toContain("Sign out");
  expect(html).toContain("Maya Chen");
  expect(html).toContain("MC");
  expect(renderToStaticMarkup(<SignIn start={() => undefined} />)).toContain(
    "Continue with GitHub",
  );
});
import { Account, accessible } from "./Account";
import { route } from "./model";
test("account repositories obey scope, search and owner filters", () => {
  expect(route("#account").page).toBe("account");
  expect(accessible("", "").length).toBeGreaterThanOrEqual(36);
  expect(accessible("CORE", "fieldworks")).toHaveLength(1);
  expect(accessible("core", "northlake")).toHaveLength(0);
  expect(accessible("unmatched", "fieldworks")).toHaveLength(0);
  expect(renderToStaticMarkup(<Account provider="Managed" />)).toContain(
    "Managed externally",
  );
});
test("profile menu links to account without listing repositories", () => {
  const html = renderToStaticMarkup(
    <Profile provider="GitHub" end={() => undefined} />,
  );
  expect(html).toContain("#account");
  expect(html).not.toContain("Repositories");
});
import { withAction, type Preferences } from "./RepoControls";
test("removing a list entry preserves pickup state and other owners", () => {
  const initial: Preferences = { hidden: [], paused: [] };
  const paused = withAction(initial, "fieldworks/cli", "pause");
  const removed = withAction(paused, "fieldworks/cli", "remove");
  expect(removed.hidden).toEqual(["fieldworks/cli"]);
  expect(removed.paused).toEqual(["fieldworks/cli"]);
  expect(withAction(removed, "fieldworks/cli", "restore")).toEqual(paused);
  expect(withAction(paused, "fieldworks/cli", "resume")).toEqual(initial);
  expect(initial.hidden).toEqual([]);
});
test("repository controls identify owner and list action", () => {
  const html = renderToStaticMarkup(<Account provider="GitHub" />);
  expect(html).toContain("Manage fieldworks/cli");
  expect(html).toContain("Manage tide-labs/cli");
  expect(html).toContain("Pickups paused");
});

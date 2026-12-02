/**
 * The process adapter's outbound port: the GitHub App's transport when
 * the settings configure an App (`github-app.ts`), and otherwise a port
 * that fails every call, since the hub has no other credential yet.
 */
import { dirname } from "node:path";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundPort } from "../core/outbound.ts";
import { githubAppOutbound } from "./github-app.ts";
import type { GithubAppSettings } from "./settings.ts";

export interface OutboundSetup {
  /** The App, or null when none is configured. */
  readonly app?: GithubAppSettings | null;
  /** The hub user's uid, which must own the App's key. */
  readonly uid?: number;
  /** The database file; the outbound budget and ledger sit beside it. */
  readonly database: string;
}

/** The outbound port for `setup`. */
export function outboundPort(setup: OutboundSetup): OutboundPort {
  const { app, uid } = setup;
  if (app == null || uid === undefined)
    return {
      call: async () => ({
        ok: false,
        failure: outboundFailure(
          "unauthorized",
          "the hub has no GitHub App configured (webhooks.github.app)",
        ),
      }),
    };
  return githubAppOutbound({
    app,
    identity: { uid },
    database: dirname(setup.database),
  });
}

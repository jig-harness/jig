/** The process adapter's governed GitHub and Linear transports. */
import { dirname, join } from "node:path";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundPort } from "../core/outbound.ts";
import { githubAppOutbound } from "./github-app.ts";
import { linearAppOutbound } from "./linear-app.ts";
import type { GithubAppSettings } from "./settings.ts";

export interface OutboundSetup {
  /** The App, or null when none is configured. */
  readonly app?: GithubAppSettings | null;
  /** The hub user's uid, which must own the credentials. */
  readonly uid?: number;
  readonly githubOwners?: readonly string[];
  /** A private file holding the Linear application's OAuth access token. */
  readonly linearTokenFile?: string;
  /** The database file; the outbound budget and ledger sit beside it. */
  readonly database: string;
  /** The listener shares its thread with all HTTP requests. */
  readonly listener?: true;
}

export function outboundPort(setup: OutboundSetup): OutboundPort {
  const { app, uid } = setup;
  const directory = dirname(setup.database);
  const github =
    app == null || uid === undefined
      ? null
      : githubAppOutbound({
          app,
          identity: { uid },
          database: directory,
          listener: setup.listener === true,
          ...(setup.githubOwners === undefined
            ? {}
            : { owners: setup.githubOwners }),
        });
  const linear = linearAppOutbound(
    setup.linearTokenFile,
    uid,
    join(directory, "outbound.sqlite"),
    fetch,
    setup.listener === true,
  );
  return {
    call: async (context, request) => {
      if (request.system === "linear") return linear.call(context, request);
      if (request.system === "github" && github !== null)
        return github.call(context, request);
      return {
        ok: false,
        failure: outboundFailure(
          "unauthorized",
          `the hub has no credential configured for ${request.system}`,
        ),
      };
    },
  };
}

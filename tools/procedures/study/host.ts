/** What a study's commands take from the machine they run on. A test brings its own. */
import { currentMs } from "../../../plugin/shared/time.ts";
import { type Examination, examineHost } from "../examination.ts";
import { type GrantSources, hostSources } from "../grants.ts";

type Env = Record<string, string | undefined>;

export interface StudyHost {
  /** Names the Jig home every private file is kept under. */
  env: Env;
  /** Where the host's grants are read. */
  grants: GrantSources;
  /** Verify that a check is confined here. */
  examine: () => Promise<Examination>;
  now: () => number;
}

export const thisHost = (env: Env): StudyHost => ({
  env,
  grants: hostSources(env),
  examine: () => examineHost(),
  now: currentMs,
});

/** Run `step` with a host that reuses one verified runtime staging directory for the call and removes it on exit. */
export async function withThisHost<T>(
  env: Env,
  step: (host: StudyHost) => Promise<T>,
): Promise<T> {
  const cleanups: (() => void)[] = [];
  const host: StudyHost = {
    env,
    grants: hostSources(env),
    examine: () =>
      examineHost({
        keepRuntime: (remove) => {
          cleanups.push(remove);
        },
      }),
    now: currentMs,
  };
  try {
    return await step(host);
  } finally {
    for (const remove of cleanups) remove();
  }
}

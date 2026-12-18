import type { DoctorCheck } from "../../runtime/component.ts";
import { readStartPolicy } from "../../shared/priorities/start-policy.ts";
import {
  defaultBranchConfig,
  repoTarget,
} from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import type { MachineConfig } from "./machine-config.ts";
import { readSection } from "./section.ts";
import { startPolicySummary } from "./start-policy-summary.ts";
import { failureText } from "../../shared/failure-text.ts";

export async function startPolicyChecks(
  machine: MachineConfig | null,
  env: Record<string, string | undefined>,
): Promise<DoctorCheck[]> {
  if (machine?.priorities?.enforce !== true) return [];
  const checks: DoctorCheck[] = [];
  for (const { path } of machine.repositories) {
    const id = "dispatch:priorities-start-policy";
    try {
      const target = await repoTarget(path);
      if (!target.ok) {
        checks.push({
          id,
          status: "warn",
          detail: `${path}: ${target.failure.reason}`,
        });
        continue;
      }
      const { slug, defaultBranch } = target.value;
      const policyId = `${id}:${slug}`;
      const where = `${slug}@${defaultBranch}:.config/jig.yaml`;
      const file = await defaultBranchConfig(target.value);
      const config = file.ok ? readSection(file.value, where) : file;
      if (!config.ok) {
        checks.push({
          id: policyId,
          status: "warn",
          detail: `${slug}: ${config.failure.reason}`,
        });
        continue;
      }
      const policy = readStartPolicy(path, slug, env, config.value.values);
      checks.push(
        policy.ok
          ? {
              id: policyId,
              status: "pass",
              detail: `${slug}: ${startPolicySummary(policy.value)}`,
            }
          : {
              id: policyId,
              status: "fail",
              detail: `${slug}: ${policy.failure.reason}`,
              fix: "Correct the repository's priorities start policy in the named file.",
            },
      );
    } catch (error) {
      checks.push({
        id,
        status: "warn",
        detail: `${path}: ${failureText(error)}`,
      });
    }
  }
  return checks;
}

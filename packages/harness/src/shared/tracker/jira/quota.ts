/**
 * The harness's Jira quota accounting: supplies the machine's SQLite quota
 * store and the probe-share admission to the pure quota core.
 */

import { sqliteBudgetStore } from "../../../../../../plugin/shared/outbound/budget.ts";
import { admitProbeRequest } from "../../../../../../plugin/shared/outbound/probe-share.ts";
import {
  admitJira as coreAdmitJira,
  holdJiraQuota,
  jiraBudgetKey,
  jiraBudgetKeys,
  jiraProbePoints,
  jiraQuotaWindow,
  observeJiraQuota,
  type JiraAdmission,
  type JiraBudgetKeys,
} from "./core/quota.ts";
import type { BudgetGovernor } from "../../../../../../plugin/shared/outbound/budget-governor.ts";

export {
  holdJiraQuota,
  jiraBudgetKey,
  jiraBudgetKeys,
  jiraProbePoints,
  jiraQuotaWindow,
  observeJiraQuota,
  type JiraAdmission,
  type JiraBudgetKeys,
};

const budget = sqliteBudgetStore();

/** Admit a Jira request against the machine's quota store and probe share. */
export function admitJira(
  governor: BudgetGovernor | undefined,
  keys: JiraBudgetKeys,
  probe: boolean,
): JiraAdmission {
  return coreAdmitJira(budget, admitProbeRequest, governor, keys, probe);
}

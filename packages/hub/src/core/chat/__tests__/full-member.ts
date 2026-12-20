import { ok } from "../../outcome.ts";
import type { SlackUserMembershipVerifier } from "../bridge-types.ts";

/** A live check that reports every actor as a full, non-bot member of the asked workspace. */
export const FULL_MEMBER: SlackUserMembershipVerifier = {
  verifyMember: ({ teamId }) =>
    ok({
      userTeamId: teamId,
      isGuest: false,
      isRestricted: false,
      isUltraRestricted: false,
      isBot: false,
    }),
};

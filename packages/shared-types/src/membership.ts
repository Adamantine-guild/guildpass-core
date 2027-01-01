export const MEMBERSHIP_STATES = [
  "active",
  "suspended",
  "revoked"
] as const;

export type MembershipState =
  (typeof MEMBERSHIP_STATES)[number];

export interface Membership {
  id: string;
  memberId: string;
  state: MembershipState;
  /**
   * Optional expiry instant, orthogonal to `state`. A membership with
   * `state = "active"` and `expiresAt` in the past grants no access.
   */
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

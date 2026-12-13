import type { Spotlight } from "./types";

export const SPOTLIGHT_INVITATION_MS = 5_000;

export type SpotlightInvitationIdentity = Readonly<Pick<
  Spotlight, "presenterId" | "target" | "startedAt" | "invitationId"
>>;

export function spotlightInvitationIdentity(spotlight: Spotlight): SpotlightInvitationIdentity {
  const { presenterId, target, startedAt, invitationId } = spotlight;
  return { presenterId, target, startedAt, ...(invitationId !== undefined ? { invitationId } : {}) };
}

export function spotlightInvitationKey(roomId: string, spotlight: Spotlight): string {
  return JSON.stringify([roomId, spotlight.presenterId, spotlight.target, spotlight.startedAt, spotlight.invitationId]);
}

export function matchesSpotlightInvitation(
  current: Spotlight | null,
  expected: SpotlightInvitationIdentity,
): boolean {
  return current !== null && current.presenterId === expected.presenterId
    && current.target === expected.target && current.startedAt === expected.startedAt
    && current.invitationId === expected.invitationId;
}

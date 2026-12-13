// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LEASE_DURATION_MS } from "@/lib/domain/engine";
import { DomainError } from "@/lib/domain/errors";
import { spotlightInvitationIdentity } from "@/lib/domain/spotlight-invitation";
import type { CanvasCommand, RevertDiagramExpectation, RevertObjectExpectation, RoomEvent } from "@/lib/domain/types";

import {
  listRoomActivities,
  readAuthorizedRoom,
  readRoomActivity,
  renameRoom,
  runActivityRevert,
  runCanvasCommand,
  runLeaseAction,
  runSemanticTransaction,
  updateSpotlight,
  updatePresence,
  upgradeMembership,
} from "./room-service";
import {
  getRoomStore,
  PRESENCE_AWAY_MS,
  subscribeToLocalRoomEvents,
} from "./room-store";

const START = new Date("2026-08-25T12:00:00.000Z");

function createTextCommand(id: string, content = id): CanvasCommand {
  return {
    type: "create",
    object: {
      id,
      kind: "text",
      x: 10,
      y: 20,
      width: 240,
      height: 80,
      rotation: 0,
      zIndex: 0,
      groupId: null,
      content,
      color: "black",
      size: "m",
      align: "start",
    },
  };
}

async function seededRoom() {
  const store = getRoomStore();
  const created = await store.createRoom({
    participantId: "p_owner",
    displayName: "Owner",
    title: "Authorization room",
  });
  const room = await store.joinRoom({
    participantId: "p_spectator",
    displayName: "Sam",
    code: created.code,
    role: "spectator",
  });
  return { store, room };
}

async function expectDomainError(
  promise: Promise<unknown>,
  code: DomainError["code"],
): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code });
    return error as DomainError;
  }
  throw new Error(`Expected ${code} to be thrown.`);
}

describe("room service authorization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.stubEnv("REDIS_URL", "");
    globalThis.__jazzboardRoomStore = undefined;
    globalThis.__jazzboardLocalState = undefined;
    globalThis.__jazzboardRedis = undefined;
  });

  afterEach(() => {
    globalThis.__jazzboardRoomStore = undefined;
    globalThis.__jazzboardLocalState = undefined;
    globalThis.__jazzboardRedis = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("allows room members to read but rejects an unrelated guest session", async () => {
    const { room } = await seededRoom();

    await expect(readAuthorizedRoom(room.id, "p_owner")).resolves.toMatchObject({ id: room.id });
    await expect(readAuthorizedRoom(room.id, "p_spectator")).resolves.toMatchObject({
      participants: { p_spectator: { role: "spectator" } },
    });
    await expectDomainError(readAuthorizedRoom(room.id, "p_outsider"), "FORBIDDEN");
  });

  it("returns an owned room snapshot without exposing stored objects or lease records", async () => {
    const { room } = await seededRoom();
    await runCanvasCommand({
      roomId: room.id, participantId: "p_owner", actorKind: "human",
      command: createTextCommand("note"),
    });
    await runLeaseAction({
      roomId: room.id, participantId: "p_owner", actorKind: "human",
      action: "acquire", objectId: "note", expectedRevision: 1, operation: "edit",
    });

    const snapshot = await readAuthorizedRoom(room.id, "p_owner");
    const expected = structuredClone(snapshot);
    snapshot.objects.note.createdBy.displayName = "Local change";
    snapshot.objects.note.diagramIds.push("not-a-committed-diagram");
    snapshot.leases.note.actor.displayName = "Local lease change";
    snapshot.participants.p_owner.human.cursor = { x: 3, y: 4 };

    await expect(readAuthorizedRoom(room.id, "p_spectator")).resolves.toEqual(expected);
  });

  it.each(["no-op", "awareness", "document"] as const)(
    "persists detached planes with aligned revisions after a %s transaction",
    async (kind) => {
      const { store, room } = await seededRoom();
      await runCanvasCommand({
        roomId: room.id, participantId: "p_owner", actorKind: "human",
        command: createTextCommand("note"),
      });
      const before = await readAuthorizedRoom(room.id, "p_owner");
      const now = before.updatedAt + 100;
      vi.setSystemTime(now);

      const returned = await store.transact(room.id, (current) => {
        if (kind === "document") {
          const note = current.objects.note;
          if (note.kind !== "text") throw new Error("Expected a text note");
          note.content = "Saved edit";
        } else if (kind === "awareness") {
          current.participants.p_owner.human.cursor = { x: 11, y: 22 };
        }
        return { room: current, result: current };
      });
      const expected = structuredClone(returned);
      expect(expected.roomRevision).toBe(before.roomRevision + Number(kind === "document"));
      expect(expected.stateRevision).toBe((before.stateRevision ?? before.roomRevision) + Number(kind !== "no-op"));
      expect(expected.updatedAt).toBe(kind === "document" ? now : before.updatedAt);
      expect(expected.objects.note).toMatchObject({
        kind: "text", content: kind === "document" ? "Saved edit" : "note",
      });
      expect(expected.participants.p_owner.human.cursor)
        .toEqual(kind === "awareness" ? { x: 11, y: 22 } : null);

      returned.objects.note.createdBy.displayName = "Edited after commit";
      returned.objects.note.diagramIds.push("unpersisted membership");
      returned.participants.p_owner.human.cursor = { x: 200, y: 400 };
      returned.title = "Unpersisted title";
      await expect(readAuthorizedRoom(room.id, "p_spectator")).resolves.toEqual(expected);
    },
  );

  it("renames a room as a durable participant mutation without touching awareness", async () => {
    const { store, room } = await seededRoom();
    const before = await store.getRoom(room.id);
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));

    const renamed = await renameRoom(
      room.id,
      "p_owner",
      "Architecture review",
      "Authorization room",
    );
    unsubscribe();

    expect(renamed.title).toBe("Architecture review");
    expect(renamed.roomRevision).toBe((before?.roomRevision ?? 0) + 1);
    expect(renamed.participants.p_owner.lastSeenAt).toBe(before?.participants.p_owner.lastSeenAt);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "room.updated",
      actor: { participantId: "p_owner", kind: "human" },
    });
  });

  it("rejects spectator and stale concurrent room renames", async () => {
    const { store, room } = await seededRoom();

    await expectDomainError(
      renameRoom(room.id, "p_spectator", "Spectator title", "Authorization room"),
      "FORBIDDEN",
    );
    await renameRoom(room.id, "p_owner", "First title", "Authorization room");
    const conflict = await expectDomainError(
      renameRoom(room.id, "p_owner", "Second title", "Authorization room"),
      "REVISION_CONFLICT",
    );

    expect(conflict.details).toEqual({
      expectedTitle: "Authorization room",
      actualTitle: "First title",
    });
    await expect(store.getRoom(room.id)).resolves.toMatchObject({ title: "First title" });
  });

  it("attributes a membership join event to the joining guest", async () => {
    const store = getRoomStore();
    const created = await store.createRoom({
      participantId: "p_owner",
      displayName: "Owner",
      title: "Membership room",
    });
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));

    await store.joinRoom({
      participantId: "p_spectator",
      displayName: "Sam",
      code: created.code,
      role: "spectator",
    });
    unsubscribe();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "presence.updated",
      actor: {
        participantId: "p_spectator",
        displayName: "Sam",
        kind: "human",
      },
    });
  });

  it("blocks spectator human and agent mutations until an explicit role upgrade", async () => {
    const { room } = await seededRoom();

    const humanError = await expectDomainError(
      runCanvasCommand({
        roomId: room.id,
        participantId: "p_spectator",
        actorKind: "human",
        command: createTextCommand("human-blocked"),
      }),
      "FORBIDDEN",
    );
    expect(humanError.details).toEqual({ role: "spectator" });

    await expectDomainError(
      runCanvasCommand({
        roomId: room.id,
        participantId: "p_spectator",
        actorKind: "agent",
        command: createTextCommand("agent-blocked"),
      }),
      "FORBIDDEN",
    );
    await expectDomainError(
      updatePresence({
        roomId: room.id,
        participantId: "p_spectator",
        actorKind: "agent",
        cursor: null,
        viewport: null,
        activity: null,
      }),
      "FORBIDDEN",
    );

    const observing = await updatePresence({
      roomId: room.id,
      participantId: "p_spectator",
      actorKind: "human",
      cursor: { x: 5, y: 10 },
      viewport: null,
      activity: null,
    });
    expect(observing).toMatchObject({
      participantId: "p_spectator",
      actorKind: "human",
      agentActive: false,
      presence: { cursor: { x: 5, y: 10 } },
    });
    expect((await readAuthorizedRoom(room.id, "p_spectator")).participants.p_spectator.role)
      .toBe("spectator");

    await upgradeMembership(room.id, "p_spectator");
    const allowed = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_spectator",
      actorKind: "agent",
      command: createTextCommand("allowed-after-upgrade"),
    });
    expect(allowed.room.participants.p_spectator).toMatchObject({
      role: "participant",
      agentActive: true,
    });
    expect(allowed.room.objects["allowed-after-upgrade"].createdBy).toMatchObject({
      participantId: "p_spectator",
      kind: "agent",
    });
  });

  it("attributes realtime mutations to the authenticated participant and server-selected actor kind", async () => {
    const { room } = await seededRoom();
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));

    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("human-note"),
    });
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      command: createTextCommand("agent-note"),
    });
    unsubscribe();

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "room.updated",
      actor: {
        participantId: "p_owner",
        displayName: "Owner",
        kind: "human",
      },
    });
    expect(events[1]).toMatchObject({
      type: "agent.activity",
      actor: {
        participantId: "p_owner",
        displayName: "Owner",
        kind: "agent",
      },
      payload: {
        room: {
          participants: {
            p_owner: {
              agent: {
                activity: {
                  type: "typing",
                  label: "Typing canvas text",
                  progress: 0,
                  objectIds: ["agent-note"],
                },
              },
            },
          },
        },
      },
    });
  });

  it("enforces leases and revisions through the transactional service boundary", async () => {
    const { store, room } = await seededRoom();
    await store.joinRoom({
      participantId: "p_bob",
      displayName: "Bob",
      code: room.code,
      role: "participant",
    });
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("note", "Initial"),
    });

    const leased = await runLeaseAction({
      action: "acquire",
      roomId: room.id,
      participantId: "p_bob",
      actorKind: "agent",
      objectId: "note",
      expectedRevision: 1,
      operation: "edit",
    });
    expect(leased.room.participants.p_bob.agentActive).toBe(true);
    expect(leased.lease?.actor).toMatchObject({ participantId: "p_bob", kind: "agent" });

    const busy = await expectDomainError(
      runCanvasCommand({
        roomId: room.id,
        participantId: "p_owner",
        actorKind: "agent",
        command: {
          type: "update",
          objectId: "note",
          expectedRevision: 1,
          operation: "edit",
          patch: { content: "Blocked" },
        },
      }),
      "OBJECT_BUSY",
    );
    expect(busy.details).toMatchObject({
      objectId: "note",
      actor: { participantId: "p_bob", displayName: "Bob", kind: "agent" },
      operation: "edit",
      currentRevision: 1,
    });
    expect((await readAuthorizedRoom(room.id, "p_owner")).participants.p_owner.agentActive).toBe(false);

    await runLeaseAction({
      action: "release",
      roomId: room.id,
      participantId: "p_bob",
      actorKind: "agent",
      objectId: "note",
      leaseId: leased.lease!.leaseId,
    });
    const updated = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: {
        type: "update",
        objectId: "note",
        expectedRevision: 1,
        operation: "edit",
        patch: { content: "Current" },
      },
    });
    expect(updated.room.objects.note).toMatchObject({ revision: 2, content: "Current" });

    const stale = await expectDomainError(
      runCanvasCommand({
        roomId: room.id,
        participantId: "p_bob",
        actorKind: "human",
        command: {
          type: "update",
          objectId: "note",
          expectedRevision: 1,
          operation: "edit",
          patch: { content: "Stale" },
        },
      }),
      "REVISION_CONFLICT",
    );
    expect(stale.details).toEqual({
      objectId: "note",
      expectedRevision: 1,
      currentRevision: 2,
    });
    expect((await readAuthorizedRoom(room.id, "p_owner")).objects.note).toMatchObject({
      revision: 2,
      content: "Current",
    });
  });

  it("keeps awareness and coordination churn out of the durable document revision", async () => {
    const { room } = await seededRoom();
    const created = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("plane-note"),
    });
    const durableRevision = created.room.roomRevision;
    const initialStateRevision = created.room.stateRevision!;

    const present = await updatePresence({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      cursor: { x: 33, y: 44 },
      viewport: null,
      activity: null,
    });
    expect(present.roomRevision).toBe(durableRevision);
    expect(present.stateRevision).toBeGreaterThan(initialStateRevision);

    const leased = await runLeaseAction({
      action: "acquire",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      objectId: "plane-note",
      expectedRevision: 1,
      operation: "move",
    });
    expect(leased.room.roomRevision).toBe(durableRevision);
    expect(leased.room.stateRevision).toBeGreaterThan(present.stateRevision!);

    const spotlighted = await updateSpotlight({
      roomId: room.id,
      participantId: "p_owner",
      action: "start",
      target: "human",
    });
    expect(spotlighted.roomRevision).toBe(durableRevision);
    expect(spotlighted.stateRevision).toBeGreaterThan(leased.room.stateRevision!);

    const updated = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: {
        type: "update",
        objectId: "plane-note",
        expectedRevision: 1,
        leaseId: leased.lease!.leaseId,
        operation: "edit",
        patch: { content: "Durable edit" },
      },
    });
    expect(updated.room.roomRevision).toBe(durableRevision + 1);
    expect(updated.room.stateRevision).toBeGreaterThan(spotlighted.stateRevision!);
  });

  it("handles a multi-object lease lifecycle in one room transaction per action", async () => {
    const { room } = await seededRoom();
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("batch-a"),
    });
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("batch-b"),
    });
    const baseline = await readAuthorizedRoom(room.id, "p_owner");

    const acquired = await runLeaseAction({
      action: "acquire-many",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      targets: [
        { objectId: "batch-a", expectedRevision: 1, operation: "move" },
        { objectId: "batch-b", expectedRevision: 1, operation: "resize" },
      ],
    });
    expect("leases" in acquired && acquired.leases).toHaveLength(2);
    expect(acquired.room.roomRevision).toBe(baseline.roomRevision);
    expect(acquired.room.stateRevision).toBe(baseline.stateRevision! + 1);

    if (!("leases" in acquired)) throw new Error("Expected batch leases.");
    const targets = acquired.leases.map(({ objectId, leaseId }) => ({ objectId, leaseId }));
    vi.setSystemTime(new Date(START.getTime() + 100));
    const renewed = await runLeaseAction({
      action: "renew-many",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      targets,
    });
    expect(renewed.room.stateRevision).toBe(acquired.room.stateRevision! + 1);

    const released = await runLeaseAction({
      action: "release-many",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      targets,
    });
    expect("leases" in released && released.leases).toEqual([]);
    expect(released.room.leases).toEqual({});
    expect(released.room.stateRevision).toBe(renewed.room.stateRevision! + 1);
  });

  it("persists liveness, lease expiry, and presenter Spotlight teardown as one revisioned transition", async () => {
    const { room } = await seededRoom();
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("expiring-note"),
    });
    await runLeaseAction({
      action: "acquire",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      objectId: "expiring-note",
      expectedRevision: 1,
      operation: "move",
    });
    const spotlighted = await updateSpotlight({
      roomId: room.id,
      participantId: "p_owner",
      action: "start",
      target: "human",
    });
    const durableRevision = spotlighted.roomRevision;
    const stateRevision = spotlighted.stateRevision!;
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));

    vi.setSystemTime(START.getTime() + Math.max(LEASE_DURATION_MS, PRESENCE_AWAY_MS) + 1);
    const expired = await readAuthorizedRoom(room.id, "p_owner");
    const stable = await readAuthorizedRoom(room.id, "p_owner");
    unsubscribe();

    expect(expired).toMatchObject({
      roomRevision: durableRevision,
      stateRevision: stateRevision + 1,
      participants: {
        p_owner: { connected: false },
        p_spectator: { connected: false },
      },
      leases: {},
      spotlight: null,
    });
    expect(stable.stateRevision).toBe(expired.stateRevision);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sequence: stateRevision + 1,
      type: "spotlight.updated",
      payload: {
        schemaVersion: 3,
        kind: "room.invalidated",
        stateRevision: stateRevision + 1,
        roomRevision: durableRevision,
      },
    });
  });

  it("supports Spotlight follow membership, requests, and presenter-approved handoff", async () => {
    const { room } = await seededRoom();
    await upgradeMembership(room.id, "p_spectator");
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      command: createTextCommand("spotlight-agent-work"),
    });

    const started = await updateSpotlight({
      roomId: room.id,
      participantId: "p_owner",
      action: "start",
      target: "agent",
    });
    expect(started.spotlight).toMatchObject({
      presenterId: "p_owner",
      target: "agent",
      followingParticipantIds: ["p_owner"],
      autoFollowAt: START.getTime() + 5_000,
    });

    const joined = await updateSpotlight({
      roomId: room.id,
      participantId: "p_spectator",
      action: "join",
    });
    expect(joined.spotlight?.followingParticipantIds).toEqual(["p_owner", "p_spectator"]);

    const requested = await updateSpotlight({
      roomId: room.id,
      participantId: "p_spectator",
      action: "request",
      target: "human",
    });
    expect(requested.spotlight?.handoffRequest).toMatchObject({
      requesterId: "p_spectator",
      target: "human",
    });

    const handedOff = await updateSpotlight({
      roomId: room.id,
      participantId: "p_owner",
      action: "handoff",
    });
    expect(handedOff.spotlight).toMatchObject({
      presenterId: "p_spectator",
      target: "human",
      followingParticipantIds: ["p_spectator"],
      handoffRequest: null,
    });
  });

  it("fences a scoped join and leave against the current Spotlight generation, even in the same millisecond", async () => {
    const { room } = await seededRoom();
    const roomId = room.id;
    const presenterId = "p_owner";
    const viewerId = "p_spectator";
    const start = () => updateSpotlight({ roomId, participantId: presenterId, action: "start", target: "human" });
    const previous = await start();
    const previousScope = spotlightInvitationIdentity(previous.spotlight!);
    await updateSpotlight({ roomId, participantId: presenterId, action: "stop" });
    const current = await start();
    const currentScope = spotlightInvitationIdentity(current.spotlight!);
    expect(currentScope.startedAt).toBe(previousScope.startedAt);
    expect(currentScope.invitationId).toBeTruthy();
    expect(currentScope.invitationId).not.toBe(previousScope.invitationId);
    const action = (action: "join" | "leave", expectedInvitation: typeof currentScope) =>
      updateSpotlight({ roomId, participantId: viewerId, action, expectedInvitation });

    await expectDomainError(action("join", previousScope), "REVISION_CONFLICT");
    const joined = await action("join", currentScope);
    expect(joined.spotlight?.followingParticipantIds).toEqual([presenterId, viewerId]);
    await expectDomainError(action("leave", previousScope), "REVISION_CONFLICT");
    const unchanged = await getRoomStore().getRoom(roomId);
    expect(unchanged?.stateRevision).toBe(joined.stateRevision);
    expect(unchanged?.spotlight?.followingParticipantIds).toEqual([presenterId, viewerId]);
    const declined = await action("leave", currentScope);
    expect(declined.spotlight?.followingParticipantIds).toEqual([presenterId]);
    expect(declined.roomRevision).toBe(previous.roomRevision);
  });

  it("attributes WebMCP Spotlight actions to the agent and activates it atomically", async () => {
    const { room } = await seededRoom();
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));

    const started = await updateSpotlight({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      action: "start",
      target: "agent",
    });
    unsubscribe();

    expect(started.participants.p_owner).toMatchObject({
      agentActive: true,
      connected: true,
      agent: { lastSeenAt: START.getTime() },
    });
    expect(started.spotlight).toMatchObject({ presenterId: "p_owner", target: "agent" });
    expect(events.at(-1)).toMatchObject({
      type: "spotlight.updated",
      actor: { participantId: "p_owner", kind: "agent" },
    });

    await expectDomainError(
      updateSpotlight({
        roomId: room.id,
        participantId: "p_spectator",
        actorKind: "agent",
        action: "join",
      }),
      "FORBIDDEN",
    );
  });

  it("does not expose an expired lease in an authorized room snapshot", async () => {
    const { room } = await seededRoom();
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("expiring-note"),
    });
    await runLeaseAction({
      action: "acquire",
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      objectId: "expiring-note",
      expectedRevision: 1,
      operation: "move",
    });

    vi.setSystemTime(new Date(START.getTime() + LEASE_DURATION_MS));

    expect((await readAuthorizedRoom(room.id, "p_owner")).leases).toEqual({});
  });

  it("persists private mutation records atomically and exposes concise authorized activity summaries", async () => {
    const { store, room } = await seededRoom();
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));
    const created = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("review-note", "Original"),
      metadata: { intent: "Seed the review", summary: "Created the review note" },
    });
    const updated = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      command: {
        type: "update",
        objectId: "review-note",
        expectedRevision: 1,
        operation: "edit",
        patch: { content: "Agent edit" },
      },
      metadata: { intent: "Clarify the note", summary: "Updated review copy" },
    });
    if (updated.outcome !== "applied") throw new Error("Expected a live mutation.");
    unsubscribe();

    expect(created.activity).toMatchObject({ action: "canvas.create", intent: "Seed the review" });
    expect(updated.activity).toMatchObject({
      action: "canvas.update",
      actor: { participantId: "p_owner", kind: "agent" },
      objectGuards: { "review-note": { state: "present", revision: 2 } },
    });
    expect(updated.activity).not.toHaveProperty("objectChanges");
    const privateRecord = await store.getActivity(room.id, updated.activity.id);
    expect(privateRecord?.objectChanges[0]).toMatchObject({
      objectId: "review-note",
      before: { content: "Original", revision: 1 },
      after: { content: "Agent edit", revision: 2 },
    });

    const spectatorPage = await listRoomActivities({
      roomId: room.id,
      participantId: "p_spectator",
      actorKind: "agent",
      objectId: "review-note",
    });
    expect(spectatorPage.activities).toEqual([updated.activity]);
    expect(await readRoomActivity({
      roomId: room.id,
      participantId: "p_spectator",
      activityId: updated.activity.id,
    })).toEqual(updated.activity);
    await expectDomainError(
      listRoomActivities({ roomId: room.id, participantId: "p_outsider" }),
      "FORBIDDEN",
    );
    expect(events.at(-1)?.payload).toMatchObject({ activity: updated.activity });
    expect(events.at(-1)?.payload).not.toHaveProperty("activity.objectChanges");
  });

  it("preserves the transaction input and activity before-images for both semantic writers", async () => {
    const { store, room } = await seededRoom();
    const transact = store.transact.bind(store);
    const checkedInputs: string[] = [];
    vi.spyOn(store, "transact").mockImplementation((roomId, updater, eventType) =>
      transact(roomId, (input) => {
        const before = structuredClone(input);
        const outcome = updater(input);
        expect(input).toEqual(before);
        checkedInputs.push(roomId);
        return outcome;
      }, eventType),
    );
    await runCanvasCommand({ roomId: room.id, participantId: "p_owner", actorKind: "human",
      command: createTextCommand("immutable-note", "Before") });
    const result = await runSemanticTransaction({ roomId: room.id, participantId: "p_owner", actorKind: "agent",
      transaction: { commands: [{ type: "update", objectId: "immutable-note", expectedRevision: 1,
        operation: "edit", patch: { content: "After" } }], diagramCommands: [] } });
    if (result.outcome !== "applied") throw new Error("Expected a live semantic mutation.");
    expect(checkedInputs).toHaveLength(2);
    const activity = await store.getActivity(room.id, result.activity.id);
    expect(activity?.objectChanges[0]).toMatchObject({
      before: { content: "Before", revision: 1 }, after: { content: "After", revision: 2 },
    });
  });

  it("creates an attributed forward compensation while retaining immutable history", async () => {
    const { store, room } = await seededRoom();
    await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "human",
      command: createTextCommand("revert-note", "Before"),
    });
    const target = await runCanvasCommand({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      command: {
        type: "update",
        objectId: "revert-note",
        expectedRevision: 1,
        operation: "edit",
        patch: { content: "After" },
      },
    });
    if (target.outcome !== "applied") throw new Error("Expected a live mutation.");
    const objectExpectations = Object.entries(target.activity.objectGuards).map(([objectId, guard]) =>
      guard.state === "present"
        ? { objectId, state: "present" as const, expectedRevision: guard.revision }
        : { objectId, state: "absent" as const },
    ) satisfies RevertObjectExpectation[];
    const diagramExpectations = Object.entries(target.activity.diagramGuards).map(([diagramId, guard]) =>
      guard.state === "present"
        ? { diagramId, state: "present" as const, expectedRevision: guard.revision }
        : { diagramId, state: "absent" as const },
    ) satisfies RevertDiagramExpectation[];

    await expectDomainError(
      runActivityRevert({
        roomId: room.id,
        participantId: "p_spectator",
        actorKind: "human",
        revert: { activityId: target.activity.id, objectExpectations, diagramExpectations },
      }),
      "FORBIDDEN",
    );

    const reverted = await runActivityRevert({
      roomId: room.id,
      participantId: "p_owner",
      actorKind: "agent",
      revert: {
        activityId: target.activity.id,
        objectExpectations,
        diagramExpectations,
        metadata: { intent: "Undo incorrect copy", summary: "Restored the earlier text" },
      },
    });
    if (reverted.outcome !== "applied") throw new Error("Expected a live revert.");

    expect(reverted.room.objects["revert-note"]).toMatchObject({
      content: "Before",
      revision: 3,
      lastEditedBy: { participantId: "p_owner", kind: "agent" },
    });
    expect(reverted.activity).toMatchObject({
      action: "canvas.revert",
      revertsActivityId: target.activity.id,
      intent: "Undo incorrect copy",
      objectGuards: { "revert-note": { state: "present", revision: 3 } },
    });
    expect(await store.getActivity(room.id, target.activity.id)).not.toBeNull();
    expect((await store.listActivities(room.id)).map((item) => item.id)).toEqual([
      reverted.activity.id,
      target.activity.id,
      expect.any(String),
    ]);

    const beforeRejectedRevert = await store.listActivities(room.id);
    await expectDomainError(
      runActivityRevert({
        roomId: room.id,
        participantId: "p_owner",
        actorKind: "agent",
        revert: { activityId: target.activity.id, objectExpectations, diagramExpectations },
      }),
      "REVISION_CONFLICT",
    );
    expect(await store.listActivities(room.id)).toEqual(beforeRejectedRevert);
  });

  it("does not persist an activity compensation after its object ID and revision are reused", async () => {
    const { store, room } = await seededRoom();
    const original = await runCanvasCommand({ roomId: room.id, participantId: "p_owner", actorKind: "human",
      command: createTextCommand("reused-activity-note", "Original"),
    });
    if (original.outcome !== "applied") throw new Error("Expected the original creation.");
    await runCanvasCommand({ roomId: room.id, participantId: "p_owner", actorKind: "human",
      command: { type: "delete", targets: [{ objectId: "reused-activity-note", expectedRevision: 1 }] },
    });
    vi.setSystemTime(new Date(START.getTime() + 1));
    await runCanvasCommand({ roomId: room.id, participantId: "p_owner", actorKind: "human",
      command: createTextCommand("reused-activity-note", "Replacement saved work"),
    });
    const before = await store.getRoom(room.id);
    const historyBefore = await store.listActivities(room.id);
    const events: RoomEvent[] = [];
    const unsubscribe = subscribeToLocalRoomEvents((event) => events.push(event));
    try {
      await expectDomainError(runActivityRevert({ roomId: room.id, participantId: "p_owner", actorKind: "human",
        revert: { activityId: original.activity.id,
          objectExpectations: [{ objectId: "reused-activity-note", state: "present", expectedRevision: 1 }],
          diagramExpectations: [],
        },
      }), "REVISION_CONFLICT");
    } finally { unsubscribe(); }
    expect(await store.getRoom(room.id)).toEqual(before);
    expect(await store.listActivities(room.id)).toEqual(historyBefore);
    expect(events).toEqual([]);
  });

  it("bounds the immutable per-room log while retaining newest-first order", async () => {
    const { store, room } = await seededRoom();
    for (let index = 0; index <= 200; index += 1) {
      await runCanvasCommand({
        roomId: room.id,
        participantId: "p_owner",
        actorKind: "human",
        command: createTextCommand(`bounded-${index}`),
      });
    }

    const records = await store.listActivities(room.id);
    expect(records).toHaveLength(200);
    expect(records[0].affectedObjectIds).toEqual(["bounded-200"]);
    expect(records.at(-1)?.affectedObjectIds).toEqual(["bounded-1"]);
    expect(records.some((record) => record.affectedObjectIds.includes("bounded-0"))).toBe(false);
  }, 20_000);
});

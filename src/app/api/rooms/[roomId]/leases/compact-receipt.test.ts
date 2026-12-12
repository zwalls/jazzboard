// @vitest-environment node

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DomainError } from "@/lib/domain/errors";
import { LEASE_DOCUMENT_CAPTURE_HEADER, leaseDocumentInput, leaseDocumentProof, type LeaseDocumentMaps } from "@/lib/realtime/lease-document-receipt";

const mocks = vi.hoisted(() => ({ requireGuestParticipantId: vi.fn(), runLeaseAction: vi.fn() }));
vi.mock("@/lib/server/session", () => ({ requireGuestParticipantId: mocks.requireGuestParticipantId }));
vi.mock("@/lib/server/room-service", () => ({ runLeaseAction: mocks.runLeaseAction }));

import { POST } from "./route";
import { POST as agentPOST } from "../agent/leases/route";

const id = "room_lease";
const context = { params: Promise.resolve({ roomId: id }) };
const payload = { action: "renew", objectId: "one", leaseId: "kept-token" };
const grant = { leaseId: "kept-token", objectId: "one", expiresAt: 99 };
const room = {
  id, roomRevision: 13, stateRevision: 38, objects: { one: { content: "α exact" } }, diagrams: {},
  participants: { guest: { role: "participant" } }, leases: { one: grant }, spotlight: null,
};
const proof = (revision: number, content = room) =>
  leaseDocumentProof(revision, createHash("sha256").update(leaseDocumentInput(content as unknown as LeaseDocumentMaps)).digest("hex"));
const request = (value?: string) => new Request("https://local.example/api/rooms/room_lease/leases", {
  method: "POST",
  body: JSON.stringify(payload),
  headers: { "content-type": "application/json", ...(value ? { [LEASE_DOCUMENT_CAPTURE_HEADER]: value } : {}) },
});

describe("lease document receipt negotiation", () => {
  beforeEach(() => {
    mocks.requireGuestParticipantId.mockReset().mockReturnValue("guest");
    mocks.runLeaseAction.mockReset().mockResolvedValue({ room, lease: grant });
  });

  it("omits only exact known document maps after a successful human lease", async () => {
    const expected = proof(13);
    const reply = await POST(request(expected), context);
    const { objects, diagrams, ...coordination } = room;
    expect(await reply.json()).toEqual({ ok: true, room: coordination, lease: grant, leaseDocumentReceipt: expected });
    expect(objects.one.content).toBe("α exact");
    expect(diagrams).toEqual({});
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(mocks.runLeaseAction).toHaveBeenCalledWith({ ...payload, roomId: id, participantId: "guest", actorKind: "human" });
  });

  it("keeps the complete, unchanged legacy response on cold, unknown, stale and same-revision content mismatch", async () => {
    for (const capability of [
      undefined, "v2:" + proof(13).slice(3), proof(10), proof(14), "v1:013:" + "a".repeat(64),
      "v1:9007199254740992:" + "a".repeat(64), proof(13, { ...room, objects: { one: { content: "other" } } }),
    ]) {
      const reply = await POST(request(capability), context);
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ ok: true, room, lease: grant });
    }
  });

  it("leaves the agent path full and both routes' authorization failures unchanged", async () => {
    const expected = proof(13);
    expect(await (await agentPOST(request(expected), context)).json()).toEqual({ ok: true, room, lease: grant });
    expect(mocks.runLeaseAction).toHaveBeenCalledWith({ ...payload, roomId: id, participantId: "guest", actorKind: "agent" });
    mocks.runLeaseAction.mockRejectedValue(new DomainError("LEASE_NOT_FOUND", "Expected old token.", { objectId: "one" }));
    const withProof = await POST(request(expected), context);
    const without = await POST(request(), context);
    expect(withProof.status).toBe(without.status);
    expect(await withProof.text()).toBe(await without.text());
    mocks.requireGuestParticipantId.mockImplementation(() => { throw new Error("AUTH_REQUIRED"); });
    const unauthorized = await POST(request(expected), context);
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json()).error.code).toBe("AUTH_REQUIRED");
  });
});

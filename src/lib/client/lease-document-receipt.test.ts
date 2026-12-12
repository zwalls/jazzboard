// @vitest-environment node

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomState } from "@/lib/domain/types";
import { leaseDocumentInput, leaseDocumentProof } from "@/lib/realtime/lease-document-receipt";
import { captureLeaseDocument, restoreLeaseRoom } from "./lease-document-receipt";

const room = (id = "room_alpha", content = "α") => ({
  id, roomRevision: 4, stateRevision: 7, objects: { node: { id: "node", content } },
  diagrams: {}, participants: {}, leases: {}, spotlight: null,
}) as unknown as RoomState;

afterEach(() => vi.unstubAllGlobals());

describe("capture and restore lease receipt document authority", () => {
  it("uses a full reply cold, then captures the exact document references and compatible hash", async () => {
    const initial = room();
    expect(captureLeaseDocument(initial, initial.id)).toBeNull();
    await vi.waitFor(() => expect(captureLeaseDocument(initial, initial.id)).not.toBeNull());
    const capture = captureLeaseDocument(initial, initial.id)!;
    const expected = createHash("sha256").update(leaseDocumentInput(initial)).digest("hex");
    expect(capture.proof).toBe(leaseDocumentProof(4, expected));
    expect(capture.objects).toBe(initial.objects);
    expect(capture.diagrams).toBe(initial.diagrams);
    const { objects, diagrams, ...coordination } = initial;
    const later = restoreLeaseRoom({ room: { ...coordination, stateRevision: 9 }, leaseDocumentReceipt: capture.proof }, capture);
    expect(later.objects).toBe(objects);
    expect(later.diagrams).toBe(diagrams);
    expect(later.stateRevision).toBe(9);
    expect(restoreLeaseRoom({ room: initial }, null)).toBe(initial);
  });

  it("ignores other room captures and never reattaches the newest document to an old response", async () => {
    const old = room(), current = { ...room("room_alpha", "updated"), roomRevision: 5 };
    expect(captureLeaseDocument(old, "room_alt")).toBeNull();
    expect(captureLeaseDocument(null, old.id)).toBeNull();
    expect(captureLeaseDocument(old, old.id)).toBeNull();
    await vi.waitFor(() => expect(captureLeaseDocument(old, old.id)).not.toBeNull());
    const capture = captureLeaseDocument(old, old.id)!;
    expect(captureLeaseDocument(current, current.id)).toBeNull();
    const { objects, diagrams, ...oldReply } = old;
    const restored = restoreLeaseRoom({ room: oldReply, leaseDocumentReceipt: capture.proof }, capture);
    expect(restored.objects).toBe(objects);
    expect(restored.diagrams).toBe(diagrams);
    expect(restored.objects).not.toBe(current.objects);
    expect(restoreLeaseRoom({ room: current }, capture)).toBe(current);
    expect(() => restoreLeaseRoom({ room: oldReply, leaseDocumentReceipt: "unsupported" }, capture)).toThrow();
    expect(() => restoreLeaseRoom({ room: { ...oldReply, id: "room_alt" }, leaseDocumentReceipt: capture.proof }, capture)).toThrow();
    expect(() => restoreLeaseRoom({ room: { ...oldReply, roomRevision: 5 }, leaseDocumentReceipt: capture.proof }, capture)).toThrow();
    expect(() => restoreLeaseRoom({ room: oldReply, leaseDocumentReceipt: capture.proof }, null)).toThrow();
  });

  it("fails open to the original full request when Web Crypto is unavailable", async () => {
    vi.stubGlobal("crypto", undefined);
    const current = room();
    expect(captureLeaseDocument(current, current.id)).toBeNull();
    await Promise.resolve();
    expect(captureLeaseDocument(current, current.id)).toBeNull();
    expect(restoreLeaseRoom({ room: current }, null)).toBe(current);
  });
});

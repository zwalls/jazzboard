import type { RoomState } from "@/lib/domain/types";
import {
  leaseDocumentInput,
  leaseDocumentProof,
  type LeaseDocumentMaps,
  type LeaseRoomEnvelope,
} from "@/lib/realtime/lease-document-receipt";

export type LeaseDocumentCapture = Readonly<LeaseDocumentMaps & {
  id: string;
  roomRevision: number;
  proof: string;
}>;

type Digest = { hash?: string };
const digests = new WeakMap<RoomState["objects"], WeakMap<RoomState["diagrams"], Digest>>();

/** Accepted browser document maps are immutable; a new document publishes new maps. */
export function captureLeaseDocument(room: RoomState | null, roomId: string): LeaseDocumentCapture | null {
  if (!room || room.id !== roomId || !Number.isSafeInteger(room.roomRevision) || room.roomRevision < 0) return null;
  const { objects, diagrams, roomRevision } = room;
  let diagramDigests = digests.get(objects);
  if (!diagramDigests) {
    diagramDigests = new WeakMap();
    digests.set(objects, diagramDigests);
  }
  const ready = diagramDigests.get(diagrams);
  if (!ready) {
    const pending: Digest = {};
    diagramDigests.set(diagrams, pending);
    // A cold document sends the full request immediately; compute in parallel
    // for later leases and never await hashing before authorizing a gesture.
    void Promise.resolve().then(async () => {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return;
      const bytes = new TextEncoder().encode(leaseDocumentInput({ objects, diagrams }));
      const hash = new Uint8Array(await subtle.digest("SHA-256", bytes));
      pending.hash = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }).catch(() => undefined);
    return null;
  }
  if (!ready.hash) return null;
  return { id: room.id, roomRevision, objects, diagrams, proof: leaseDocumentProof(roomRevision, ready.hash) };
}

export function restoreLeaseRoom(response: LeaseRoomEnvelope, capture: LeaseDocumentCapture | null): RoomState {
  const incoming = response.room;
  if (!Object.hasOwn(response, "leaseDocumentReceipt")) {
    if (incoming && "objects" in incoming && "diagrams" in incoming) return incoming;
  } else if (
    capture && incoming &&
    response.leaseDocumentReceipt === capture.proof &&
    incoming.id === capture.id && incoming.roomRevision === capture.roomRevision &&
    !("objects" in incoming) && !("diagrams" in incoming)
  ) {
    return { ...incoming, objects: capture.objects, diagrams: capture.diagrams };
  }
  throw new Error("Jazzboard could not verify the lease response's captured room document.");
}

import type { RoomState } from "@/lib/domain/types";

export const LEASE_DOCUMENT_CAPTURE_HEADER = "x-jazzboard-lease-document-capture";

export type LeaseDocumentMaps = Pick<RoomState, "objects" | "diagrams">;
export type LeaseReceiptRoom = Omit<RoomState, keyof LeaseDocumentMaps>;

export type LeaseRoomEnvelope =
  | { room: RoomState; leaseDocumentReceipt?: never }
  | { room: LeaseReceiptRoom; leaseDocumentReceipt: string };

export function leaseDocumentInput(maps: LeaseDocumentMaps): string {
  return JSON.stringify([maps.objects, maps.diagrams]);
}

export function leaseDocumentProof(roomRevision: number, hash: string): string {
  return `v1:${roomRevision}:${hash}`;
}

export function parseLeaseDocumentProof(value: string | null): {
  roomRevision: number;
  hash: string;
} | null {
  const match = /^v1:(0|[1-9][0-9]{0,15}):([0-9a-f]{64})$/.exec(value ?? "");
  if (!match) return null;
  const roomRevision = Number(match[1]);
  return Number.isSafeInteger(roomRevision) ? { roomRevision, hash: match[2] } : null;
}

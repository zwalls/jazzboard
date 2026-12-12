import { createHash } from "node:crypto";

import { objectLeaseActionSchema } from "@/lib/domain/schemas";
import { errorResponse, json, readJsonBody } from "@/lib/server/http";
import { runLeaseAction } from "@/lib/server/room-service";
import { requireGuestParticipantId } from "@/lib/server/session";
import {
  LEASE_DOCUMENT_CAPTURE_HEADER,
  leaseDocumentInput,
  parseLeaseDocumentProof,
} from "@/lib/realtime/lease-document-receipt";

type Context = { params: Promise<{ roomId: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    const participantId = requireGuestParticipantId(request);
    const { roomId } = await context.params;
    const body = objectLeaseActionSchema.parse(await readJsonBody(request));
    const result = await runLeaseAction({ ...body, roomId, participantId, actorKind: "human" });
    const full = { ok: true, ...result };
    const proof = request.headers.get(LEASE_DOCUMENT_CAPTURE_HEADER);
    const capture = parseLeaseDocumentProof(proof);
    if (
      capture && result.room.id === roomId && result.room.roomRevision === capture.roomRevision &&
      createHash("sha256").update(leaseDocumentInput(result.room)).digest("hex") === capture.hash
    ) {
      const { objects, diagrams, ...room } = result.room;
      void objects;
      void diagrams;
      return json({ ...full, room, leaseDocumentReceipt: proof });
    }
    return json(full);
  } catch (error) {
    return errorResponse(error);
  }
}

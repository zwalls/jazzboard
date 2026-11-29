import { errorResponse, json } from "@/lib/server/http";
import { listRemoteMcpPresence, remoteRoomIdSchema } from "@/lib/server/remote-mcp-auth";
import { loadRemoteMcpConfiguration } from "@/lib/server/remote-mcp-config";
import { readAuthorizedRoom } from "@/lib/server/room-service";
import { requireGuestParticipantId } from "@/lib/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ roomId: string }> }) {
  const config = loadRemoteMcpConfiguration();
  if (!config || new URL(request.url).origin !== config.resource.origin) {
    return json({ error: "Not found." }, { status: 404 });
  }
  try {
    const participantId = requireGuestParticipantId(request);
    const roomId = remoteRoomIdSchema.parse((await context.params).roomId);
    const room = await readAuthorizedRoom(roomId, participantId);
    const agents = (await listRemoteMcpPresence(config.resource, roomId))
      .filter((entry) => Object.hasOwn(room.participants, entry.participantId));
    return json({ ok: true, agents });
  } catch (error) {
    return errorResponse(error);
  }
}

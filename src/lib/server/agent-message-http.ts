import { after } from "next/server";

import { DomainError } from "@/lib/domain/errors";
import {
  agentMessageIdSchema,
  agentMessageListQuerySchema,
  claimAgentMessageSchema,
  createAgentMessageSchema,
  replyAgentMessageSchema,
} from "@/lib/agent-messages/schemas";

import { dispatchAgentMention } from "./agent-mention-events";
import { remoteGrantIdSchema } from "./remote-mcp-auth";

import { errorResponse, json, readJsonBody, runMutationRequest } from "./http";
import {
  claimAgentMessage,
  createAgentMessage,
  listAgentMessages,
  replyAgentMessage,
} from "./agent-message-service";
import { requireGuestParticipantId } from "./session";

type RoomContext = { params: Promise<{ roomId: string }> };
type MessageContext = { params: Promise<{ roomId: string; messageId: string }> };

export async function handleAgentMessageList(
  request: Request,
  context: RoomContext,
  order: "oldest" | "newest",
): Promise<Response> {
  try {
    const participantId = requireGuestParticipantId(request);
    const { roomId } = await context.params;
    const { connectionId: rawConnectionId, ...filters } = Object.fromEntries(new URL(request.url).searchParams);
    const query = agentMessageListQuerySchema.parse(filters);
    if (rawConnectionId !== undefined && order !== "newest") {
      throw new DomainError("FORBIDDEN", "The browser agent cannot access a remote bot's inbox.");
    }
    const connectionId = rawConnectionId === undefined ? undefined : remoteGrantIdSchema.parse(rawConnectionId);
    const result = await listAgentMessages({ roomId, participantId, connectionId, ...query, order });
    return json({ ok: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleAgentMessageCreate(
  request: Request,
  context: RoomContext,
): Promise<Response> {
  try {
    const participantId = requireGuestParticipantId(request);
    const { roomId } = await context.params;
    const body = createAgentMessageSchema.parse(await readJsonBody(request));
    if (body.connectionId && request.headers.get("origin") !== new URL(request.url).origin) {
      throw new DomainError("FORBIDDEN", "Open Jazzboard to send an addressed request.");
    }
    const message = await runMutationRequest({
      request,
      participantId,
      roomId,
      operation: "room.agent-message.create",
      actorKind: "human",
      parsedBody: body,
      execute: () => createAgentMessage({ roomId, participantId, ...body }),
    });
    if (body.connectionId && process.env.JAZZBOARD_MENTION_CALLBACK_ORIGIN) {
      const connectionId = body.connectionId;
      after(() => dispatchAgentMention(roomId, participantId, connectionId));
    }
    return json({ ok: true, message });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleAgentMessageClaim(
  request: Request,
  context: MessageContext,
): Promise<Response> {
  try {
    const participantId = requireGuestParticipantId(request);
    const { roomId, messageId: rawMessageId } = await context.params;
    const messageId = agentMessageIdSchema.parse(rawMessageId);
    const body = claimAgentMessageSchema.parse(await readJsonBody(request));
    const result = await runMutationRequest({
      request,
      participantId,
      roomId,
      operation: "room.agent-message.claim",
      actorKind: "agent",
      parsedBody: { messageId, ...body },
      execute: () => claimAgentMessage({ roomId, participantId, messageId, ...body }),
    });
    return json({ ok: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleAgentMessageReply(
  request: Request,
  context: MessageContext,
): Promise<Response> {
  try {
    const participantId = requireGuestParticipantId(request);
    const { roomId, messageId: rawMessageId } = await context.params;
    const messageId = agentMessageIdSchema.parse(rawMessageId);
    const body = replyAgentMessageSchema.parse(await readJsonBody(request));
    const message = await runMutationRequest({
      request,
      participantId,
      roomId,
      operation: "room.agent-message.reply",
      actorKind: "agent",
      parsedBody: { messageId, ...body },
      execute: () => replyAgentMessage({ roomId, participantId, messageId, ...body }),
    });
    return json({ ok: true, message });
  } catch (error) {
    return errorResponse(error);
  }
}

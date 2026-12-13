// @vitest-environment node

import { randomBytes, randomUUID } from "node:crypto";
import Redis from "ioredis";
import { Webhook } from "standardwebhooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAgentMessage } from "./agent-message-service";
import { dispatchAgentMention, reconcileAgentMentions } from "./agent-mention-events";
import { postMentionWebhook } from "./agent-mention-webhook";
import { createRemoteMcpGrant, revokeRemoteMcpGrant } from "./remote-mcp-auth";
import { handleRemoteMcp } from "./remote-mcp-route";
import { sha256 } from "./idempotency";
import { getRoomStore } from "./room-store";

vi.mock("./agent-mention-webhook", async (load) => ({
  ...await load<typeof import("./agent-mention-webhook")>(),
  postMentionWebhook: vi.fn(),
}));

const redisUrl = process.env.JAZZBOARD_MENTION_REDIS_TEST_URL;
const live = redisUrl ? describe : describe.skip;
const origin = "https://receiver.example.com";
const callback = origin + "/events/fixture";
const endpoint = "http://127.0.0.1:44444/api/mcp";
const resource = new URL(endpoint);
const name = "jazzboard.agent_mentioned";
const secret = "whsec_" + randomBytes(32).toString("base64");
const namespace = "jazzboard:{agent-mention-events}:v1:";
const acceptedStatuses: number[] = [];
const received: { header: string; data: unknown }[] = [];

async function rpc(token: string, method: string, params?: Record<string, unknown>) {
  const result = await handleRemoteMcp(new Request(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, ...(params === undefined ? {} : { params }) }),
  }));
  expect(result.status).toBe(200);
  const envelope = await result.text();
  return JSON.parse(result.headers.get("content-type")?.includes("text/event-stream")
    ? envelope.split("\n").find((line) => line.startsWith("data: "))!.slice(6)
    : envelope);
}

live("Jazzboard mentions over real Redis and the native MCP Events SDK", () => {
  let redis: Redis;
  let record: string | undefined;
  beforeAll(async () => {
    vi.stubEnv("JAZZBOARD_AGENT_MENTIONS_ENABLED", "1");
    vi.stubEnv("REDIS_URL", redisUrl!);
    vi.stubEnv("JAZZBOARD_REMOTE_MCP_ENABLED", "1");
    vi.stubEnv("JAZZBOARD_REMOTE_MCP_RESOURCE", endpoint);
    vi.stubEnv("JAZZBOARD_MENTION_CALLBACK_ORIGIN", origin);
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    redis = new Redis(redisUrl!);
    await redis.ping();
    vi.mocked(postMentionWebhook).mockImplementation(async (_url, encoded, headers) => {
      const signed = new Webhook(secret).verify(encoded, headers) as { challenge?: string; type?: string; eventId?: string; data?: unknown };
      if (signed.type === "verification") {
        return { status: 200, response: JSON.stringify({ challenge: signed.challenge }) };
      }
      expect(headers["webhook-id"]).toBe(signed.eventId);
      received.push({ header: headers["webhook-id"], data: signed.data });
      return { status: acceptedStatuses.shift() ?? 204, response: "" };
    });
  });
  afterAll(async () => {
    if (redis) {
      if (record) {
        await redis.del(record, record + ":pending", record + ":lease");
        await redis.zrem(namespace + "due", record);
      }
      await redis.quit();
    }
    await globalThis.__jazzboardRedis?.quit();
    globalThis.__jazzboardRedis = undefined;
    globalThis.__jazzboardRoomStore = undefined;
    vi.unstubAllEnvs();
  });
  it("advertises, verifies, deduplicates, retries, unsubscribes and respects revoke", async () => {
    const participantId = "p_" + randomUUID();
    const room = await getRoomStore().createRoom({ participantId, displayName: "Owner", title: "Mention delivery fixture" });
    const roomId = room.id;
    const issue = (access: "write" | "read") => createRemoteMcpGrant(resource, { roomId, participantId, label: "Fixture", access });
    const bot = await issue("write"), sibling = await issue("write"), read = await issue("read");
    const args = { roomId };
    const delivery = { mode: "webhook", url: callback, secret };
    const send = (connectionId: string, messageId: string) => createAgentMessage({
      roomId, participantId, connectionId, messageId, prompt: "Private prompt", selectedObjectIds: ["target_object"],
    });
    const init = await rpc(bot.token, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1.0.0" },
    });
    expect(init.result.capabilities.events).toEqual({});
    expect((await rpc(bot.token, "events/list", {})).result.events[0]).toMatchObject({ name, delivery: ["webhook"] });
    expect((await rpc(read.token, "events/list", {})).result.events).toEqual([]);
    const wrongRoom = "room_" + randomUUID();
    expect((await rpc(bot.token, "events/subscribe", { name, arguments: { roomId: wrongRoom }, delivery })).error).toBeDefined();
    const blocked = await rpc(bot.token, "events/subscribe", {
      name, arguments: args, delivery: { ...delivery, url: "https://untrusted.example.com/events" },
    });
    expect(blocked.error).toBeDefined();
    expect(postMentionWebhook).not.toHaveBeenCalled();

    const subscribed = await rpc(bot.token, "events/subscribe", { name, arguments: args, delivery });
    expect(subscribed.result).toMatchObject({ id: expect.any(String), refreshBefore: expect.any(String), cursor: null });
    record = namespace + sha256(JSON.stringify([roomId, participantId, bot.id]));
    expect(await redis.get(record)).not.toContain(secret);
    await send(sibling.id, "not_for_you");
    expect(received).toHaveLength(0);
    await send(bot.id, "mention_to_deliver");
    acceptedStatuses.push(503);
    await Promise.all([
      dispatchAgentMention(roomId, participantId, bot.id),
      dispatchAgentMention(roomId, participantId, bot.id),
    ]);
    expect(received).toHaveLength(1);
    expect(received[0].data).toEqual({ roomId, messageId: "mention_to_deliver", objectIds: ["target_object"] });
    expect(JSON.stringify(received)).not.toContain("Private prompt");
    expect(await reconcileAgentMentions()).toEqual({ checked: 0, failed: 0 });
    await new Promise((resolve) => setTimeout(resolve, 3100));
    expect(await reconcileAgentMentions()).toEqual({ checked: 1, failed: 0 });
    expect(received).toHaveLength(2);
    expect(received[0].header).toBe(received[1].header);
    await dispatchAgentMention(roomId, participantId, bot.id);
    expect(received).toHaveLength(2);

    const leave = { name, arguments: args, delivery: { mode: "webhook", url: callback } };
    expect((await rpc(bot.token, "events/unsubscribe", leave)).result).toEqual({});
    expect((await rpc(bot.token, "events/unsubscribe", leave)).result).toEqual({});
    await send(bot.id, "after_unsubscribe");
    await dispatchAgentMention(roomId, participantId, bot.id);
    expect(received).toHaveLength(2);

    expect((await rpc(bot.token, "events/subscribe", { name, arguments: args, delivery })).result).toBeDefined();
    await send(bot.id, "queued_before_revoke");
    await revokeRemoteMcpGrant(resource, roomId, participantId, bot.id);
    await dispatchAgentMention(roomId, participantId, bot.id);
    expect(received).toHaveLength(2);
    expect(await redis.get(record)).toBeNull();
  }, 12000);

  it("drains a contended burst in FIFO order, leaves further work due and fences concurrent wakes", async () => {
    received.length = 0;
    const participantId = "p_" + randomUUID();
    const room = await getRoomStore().createRoom({ participantId, displayName: "Owner", title: "Burst fixture" });
    const roomId = room.id;
    const bot = await createRemoteMcpGrant(resource, { roomId, participantId, label: "Fixture", access: "write" });
    const subscribed = await rpc(bot.token, "events/subscribe", {
      name, arguments: { roomId }, delivery: { mode: "webhook", url: callback, secret },
    });
    expect(subscribed.result.id).toEqual(expect.any(String));
    record = namespace + sha256(JSON.stringify([roomId, participantId, bot.id]));
    const send = (messageId: string) => createAgentMessage({
      roomId, participantId, connectionId: bot.id, messageId, prompt: "Synthetic prompt", selectedObjectIds: [messageId],
    });
    const wake = () => dispatchAgentMention(roomId, participantId, bot.id);
    const seen = () => received.map(({ data }) => (data as { messageId: string }).messageId);
    let release!: () => void;
    let started!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const began = new Promise<void>((resolve) => { started = resolve; });
    const webHook = vi.mocked(postMentionWebhook);
    const transport = webHook.getMockImplementation()!;
    webHook.mockImplementationOnce(async (...args) => {
      const result = await transport(...args);
      started();
      await hold;
      return result;
    });

    await send("burst_a");
    const active = wake();
    try {
      await began;
      for (const id of ["burst_b", "burst_c", "burst_d", "burst_e"]) {
        await send(id);
        await wake();
      }
      expect(seen()).toEqual(["burst_a"]);
      release();
      await active;

      expect(seen()).toEqual(["burst_a", "burst_b", "burst_c"]);
      const advanced = JSON.parse((await redis.get(record))!);
      expect(advanced).toMatchObject({ sequence: 3, retry: 0 });
      expect(Number(await redis.zscore(namespace + "due", record))).toBeLessThanOrEqual(Date.now());
      await Promise.all([reconcileAgentMentions(), reconcileAgentMentions()]);
      expect(seen()).toEqual(["burst_a", "burst_b", "burst_c", "burst_d", "burst_e"]);
      expect(new Set(received.map(({ header }) => header)).size).toBe(5);
    } finally {
      release();
      await active;
    }
  }, 12_000);

});

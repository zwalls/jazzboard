import { createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { experimental_registerMcpEvents, experimental_validateMcpEventDelivery } from "mcp-handler";
import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { listAgentMessages } from "./agent-message-service";
import { postMentionWebhook, signedMentionHeaders, trustedMentionCallback } from "./agent-mention-webhook";
import { sha256 } from "./idempotency";
import { listRemoteMcpGrants, remoteGrantIdSchema, remoteRoomIdSchema, requireRemoteMcpGrant } from "./remote-mcp-auth";
import { agentMentionsEnabled, loadRemoteMcpConfiguration } from "./remote-mcp-config";
import { getRedisForRealtime, getRoomStore } from "./room-store";
import { deriveSessionSecretValue } from "./session";

const name = "jazzboard.agent_mentioned";
const prefix = "jazzboard:{agent-mention-events}:v1:";
const due = prefix + "due";
const feed = z.strictObject({ roomId: remoteRoomIdSchema });
const payload = z.strictObject({ roomId: remoteRoomIdSchema, messageId: z.string(), objectIds: z.array(z.string()).max(100) });
const Principal = z.tuple([remoteRoomIdSchema, z.string().min(1).max(160), remoteGrantIdSchema]);
type Principal = z.infer<typeof Principal>;
type Entry = {
  id: string; principal: string; name: string; arguments: { roomId: string };
  url: string; sealed: string; previous?: string; rotateUntil?: number;
  refreshBefore: string; since: number; sequence: number; retry: number;
  notBefore: number; optedAt: number; operation: string;
};
type Store = NonNullable<ReturnType<typeof getRedisForRealtime>>;

function config() {
  const mcp = loadRemoteMcpConfiguration();
  const origin = process.env.JAZZBOARD_MENTION_CALLBACK_ORIGIN;
  if (!agentMentionsEnabled() || !mcp || !origin || !trustedMentionCallback(origin, origin)) return null;
  const redis = getRedisForRealtime();
  return redis ? { mcp, origin, redis } : null;
}

function slot(principal: string) {
  return prefix + sha256(principal);
}
function scopedPrincipal(auth: AuthInfo) {
  const roomId = remoteRoomIdSchema.parse(auth.extra?.roomId);
  const grant = requireRemoteMcpGrant(auth, roomId, "read");
  return JSON.stringify([roomId, grant.participantId, grant.id]);
}
function unpack(principal: string): Principal {
  return Principal.parse(JSON.parse(principal));
}
async function authorized(args: Record<string, unknown>, principal: string) {
  const current = config();
  if (!current) return false;
  const [roomId, participantId, id] = unpack(principal);
  if (args.roomId !== roomId) return false;
  const [grants, room] = await Promise.all([
    listRemoteMcpGrants(current.mcp.resource, roomId, participantId),
    getRoomStore().getRoom(roomId),
  ]);
  return room?.participants[participantId]?.role === "participant"
    && grants.some((grant) => grant.id === id && grant.access === "write");
}
const event = {
  name, description: "A human explicitly mentioned this bot in a private Jazzboard message.",
  inputSchema: feed, payloadSchema: payload,
  authorizeDiscovery: ({ authInfo }: { authInfo: AuthInfo }) => authInfo.scopes.includes("room:write"),
  authorize: (args: Record<string, unknown>, { principal }: { principal: string }) => authorized(args, principal),
};

function keyForSecret() {
  return Buffer.from(deriveSessionSecretValue("mcp-mention-webhook", "encryption-key"), "base64url");
}
function seal(value: string, id: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", keyForSecret(), iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}
function unseal(value: string, id: string) {
  const data = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", keyForSecret(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

const PREPARE = `
local current = redis.call('GET', KEYS[1])
if current and cjson.decode(current).id ~= ARGV[1] then return 0 end
if redis.call('SET', KEYS[2], ARGV[2], 'NX', 'PX', 12000) then return 1 end
return 0
`;
const UPSERT = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
redis.call('ZADD', KEYS[3], ARGV[4], KEYS[1])
return 1
`;
const REMOVE = `
local raw = redis.call('GET', KEYS[1])
if raw and cjson.decode(raw).id ~= ARGV[1] then return 0 end
local pending = redis.call('GET', KEYS[2])
if not raw and (not pending or string.sub(pending, 1, string.len(ARGV[1])+1) ~= ARGV[1]..':') then return 0 end
redis.call('DEL', KEYS[1], KEYS[2])
redis.call('ZREM', KEYS[3], KEYS[1])
return 1
`;
const ADVANCE = `
local raw = redis.call('GET', KEYS[1])
if not raw or raw ~= ARGV[1] or redis.call('GET', KEYS[3]) ~= ARGV[4] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
  redis.call('ZREM', KEYS[2], KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
  redis.call('ZADD', KEYS[2], ARGV[3], KEYS[1])
end
return 1
`;
const REMOVE_GONE = `
if redis.call('EXISTS', KEYS[1]) == 0 then redis.call('ZREM', KEYS[2], KEYS[1]) end
return 1
`;
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

export function registerAgentMentionEvents(server: McpServer) {
  const current = config();
  if (!current) return;
  const { redis, origin } = current;
  experimental_registerMcpEvents(server, {
    getPrincipal: scopedPrincipal,
    events: [event],
    subscriptions: {
      async prepare(key) {
        if (!trustedMentionCallback(key.url, origin)) throw new Error("Webhook destination not configured.");
        const location = slot(key.principal), operation = key.id + ":" + randomUUID();
        if (await redis.eval(PREPARE, 2, location, location + ":pending", key.id, operation) !== 1) {
          throw new Error("Subscription reservation unavailable.");
        }
        return operation;
      },
      async upsert(subscription, _context, operation) {
        const location = slot(subscription.principal);
        const raw = await redis.get(location);
        const old: Entry | null = raw ? JSON.parse(raw) : null;
        if (subscription.cursor !== null || !subscription.refreshBefore
          || !await authorized(subscription.arguments, subscription.principal)) throw new Error("Subscription unavailable.");
        const now = Date.now(), added: Entry = {
          id: subscription.id, principal: subscription.principal, name: subscription.name,
          arguments: feed.parse(subscription.arguments), url: subscription.url,
          sealed: seal(subscription.secret, subscription.id),
          refreshBefore: subscription.refreshBefore, since: old?.since ?? now,
          sequence: old?.sequence ?? 0, retry: 0, notBefore: now, optedAt: now, operation,
        };
        if (old && unseal(old.sealed, old.id) !== subscription.secret) {
          added.previous = old.sealed;
          added.rotateUntil = now + 120000;
        } else if (old?.previous && (old.rotateUntil ?? 0) > now) {
          added.previous = old.previous;
          added.rotateUntil = old.rotateUntil;
        }
        if (await redis.eval(UPSERT, 3, location, location + ":pending", due, operation,
          JSON.stringify(added), Date.parse(subscription.refreshBefore) - now, now) !== 1) {
          throw new Error("Subscription was cancelled or superseded.");
        }
        return { cursor: null, truncated: false };
      },
      async remove(key) {
        const location = slot(key.principal);
        await redis.eval(REMOVE, 3, location, location + ":pending", due, key.id);
        return true;
      },
    },
    delivery: {
      async verifyEndpoint(target, context) {
        const url = trustedMentionCallback(target.url, origin);
        if (!url) return { verified: false, reason: "challenge_failed" };
        try {
          const challenge = randomBytes(24).toString("base64url"), id = "verify_" + randomUUID();
          const body = JSON.stringify({ type: "verification", challenge });
          const { status, response } = await postMentionWebhook(url, body,
            signedMentionHeaders(id, target.id, target.secret, body, new Date()), context.signal);
          if (status < 200 || status >= 300) return { verified: false, reason: "challenge_failed" };
          const echoed: unknown = JSON.parse(response)?.challenge;
          return typeof echoed === "string" && Buffer.byteLength(echoed) === Buffer.byteLength(challenge)
            && timingSafeEqual(Buffer.from(echoed), Buffer.from(challenge))
            ? { verified: true } : { verified: false, reason: "challenge_failed" };
        } catch {
          return { verified: false, reason: "challenge_failed" };
        }
      },
    },
  });
}

async function dispatch(redis: Store, origin: string, location: string, immediate = false) {
  const lease = location + ":lease", leaseId = randomUUID();
  if (!await redis.set(lease, leaseId, "PX", 20000, "NX")) return;
  try {
    const raw = await redis.get(location);
    if (!raw) {
      await redis.eval(REMOVE_GONE, 2, location, due);
      return;
    }
    const subscription = JSON.parse(raw) as Entry;
    if (subscription.notBefore > Date.now() && (!immediate || subscription.retry > 0)) return;
    const advance = (entry: Entry | null) => redis.eval(ADVANCE, 3, location, due, lease, raw,
      entry ? JSON.stringify(entry) : "", entry?.notBefore ?? 0, leaseId);
    const url = trustedMentionCallback(subscription.url, origin);
    if (!url || Date.parse(subscription.refreshBefore) <= Date.now()
      || !await authorized(subscription.arguments, subscription.principal)) {
      await advance(null);
      return;
    }
    const [roomId, participantId, connectionId] = unpack(subscription.principal);
    const inbox = await listAgentMessages({
      roomId, participantId, connectionId, limit: 1, afterSequence: subscription.sequence,
    });
    const message = inbox.messages[0];
    if (!message || message.createdAt < subscription.since || message.state === "answered") {
      await advance({
        ...subscription, sequence: message?.sequence ?? subscription.sequence,
        notBefore: Date.now() + (message ? 0 : 60_000), retry: 0,
      });
      return;
    }
    const data = { roomId, messageId: message.id, objectIds: message.context.selection.objectIds };
    await experimental_validateMcpEventDelivery({ event, subscription, payload: data });
    if (await redis.get(location) !== raw || await redis.get(lease) !== leaseId) return;
    const id = "mention_" + sha256(JSON.stringify([roomId, connectionId, message.id, message.sequence, message.createdAt]));
    const body = JSON.stringify({ eventId: id, name, timestamp: new Date(message.createdAt).toISOString(), data, cursor: null });
    let status = 0;
    try {
      const { sealed, previous, rotateUntil } = subscription;
      const headers = signedMentionHeaders(id, subscription.id, unseal(sealed, subscription.id), body, new Date(),
        previous && (rotateUntil ?? 0) > Date.now() ? unseal(previous, subscription.id) : undefined);
      ({ status } = await postMentionWebhook(url, body, headers));
    } catch {
      status = 0;
    }
    if (status === 410) {
      await advance(null);
      return;
    }
    const success = status >= 200 && status < 300;
    const retryable = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
    const failures = subscription.retry + 1;
    const retry = !success && retryable && failures < 6;
    await advance({
      ...subscription, sequence: retry ? subscription.sequence : message.sequence, retry: retry ? failures : 0,
      notBefore: Date.now() + (retry ? 1500 * 2 ** failures : 0),
    });
  } finally {
    await redis.eval(RELEASE, 1, lease, leaseId);
  }
}

export async function dispatchAgentMention(roomId: string, participantId: string, connectionId: string) {
  const current = config();
  if (current) await dispatch(current.redis, current.origin, slot(JSON.stringify([roomId, participantId, connectionId])), true);
}

export async function reconcileAgentMentions() {
  const current = config();
  if (!current) return { checked: 0, failed: 0 };
  const keys = await current.redis.zrangebyscore(due, 0, Date.now(), "LIMIT", 0, 24);
  let failed = 0;
  for (let i = 0; i < keys.length; i += 6) {
    const results = await Promise.allSettled(keys.slice(i, i + 6).map((key) => dispatch(current.redis, current.origin, key)));
    failed += results.filter((result) => result.status === "rejected").length;
  }
  return { checked: keys.length, failed };
}

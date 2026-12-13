import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

import ipaddr from "ipaddr.js";
import { Webhook } from "standardwebhooks";

const RESPONSE_LIMIT = 4096;
export const MENTION_WEBHOOK_TIMEOUT_MS = 6_000;

export function trustedMentionCallback(value: string, origin: string): URL | null {
  try {
    const url = new URL(value);
    return value.length <= 2048 && url.origin === origin && url.protocol === "https:"
      && !url.username && !url.password && !url.hash && !url.port
      && !isIP(url.hostname) && !url.hostname.startsWith("[") ? url : null;
  } catch {
    return null;
  }
}

export function signedMentionHeaders(id: string, subscriptionId: string, secret: string, body: string, now: Date, previousSecret?: string) {
  const secrets = previousSecret && previousSecret !== secret ? [secret, previousSecret] : [secret];
  return {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    "webhook-id": id,
    "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
    "webhook-signature": secrets.map((value) => new Webhook(value).sign(id, now, body)).join(" "),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}

export async function postMentionWebhook(
  url: URL, body: string, headers: Record<string, string>, requestSignal?: AbortSignal,
): Promise<{ status: number; response: string }> {
  const signal = AbortSignal.any([AbortSignal.timeout(MENTION_WEBHOOK_TIMEOUT_MS), ...(requestSignal ? [requestSignal] : [])]);
  const addresses = await lookup(url.hostname, { all: true, family: 4 });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => ipaddr.parse(address).range() !== "unicast")) {
    throw new Error("Invalid webhook destination.");
  }
  const address = addresses[0].address;
  return new Promise((resolve, reject) => {
    const outgoing = request({
      hostname: url.hostname,
      servername: url.hostname,
      path: url.pathname + url.search,
      method: "POST",
      headers,
      agent: false,
      family: 4,
      lookup: (_host, _options, done) => done(null, address, 4),
      signal,
    }, (incoming) => {
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > RESPONSE_LIMIT) {
          incoming.destroy(new Error("Webhook response too large."));
          return;
        }
        chunks.push(chunk);
      });
      incoming.on("error", reject);
      incoming.on("end", () => resolve({
        status: incoming.statusCode ?? 502, response: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

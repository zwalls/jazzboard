// @vitest-environment node

import { randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { signedMentionHeaders, trustedMentionCallback } from "./agent-mention-webhook";

describe("mention webhook boundary", () => {
  const origin = "https://receiver.example.com";
  it("accepts only the configured HTTPS origin", () => {
    expect(trustedMentionCallback(origin + "/mcp/callback", origin)?.origin).toBe(origin);
    for (const url of [
      "http://receiver.example.com/",
      "https://receiver.example.com.example.net/",
      "https://receiver.example.com:8443/",
      "https://user@receiver.example.com/",
      "https://receiver.example.com/#anchor",
      "https://127.0.0.1/",
      "https://[::1]/",
    ]) {
      expect(trustedMentionCallback(url, origin)).toBeNull();
    }
    expect(trustedMentionCallback("https://127.0.0.1/", "https://127.0.0.1")).toBeNull();
  });

  it("binds exact event bytes and signs with both keys during rotation", () => {
    const keys = [0, 1].map(() => "whsec_" + randomBytes(32).toString("base64"));
    const body = JSON.stringify({ eventId: "mention_a", data: { messageId: "a" } });
    const headers = signedMentionHeaders("mention_a", "sub_id", keys[0], body, new Date(), keys[1]);
    expect(headers["X-MCP-Subscription-Id"]).toBe("sub_id");
    for (const key of keys) {
      const verifier = new Webhook(key);
      expect(verifier.verify(body, headers)).toEqual(JSON.parse(body));
      expect(() => verifier.verify(body.replace('"a"', '"b"'), headers)).toThrow();
    }
  });
});

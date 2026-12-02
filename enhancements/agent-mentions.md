# Addressed agent mentions

Open Ask, optionally with a selection, and type `@` to pick a named edit-enabled MCP connection. The picker binds the choice to a connection ID, not the display label. An ordinary Ask remains in its original browser-agent inbox. Each named connection has its own private message stream, and the sender can switch inboxes to see its reply.

## Delivery and work

The authenticated MCP endpoint exposes `jazzboard.agent_mentioned` when events are enabled. Subscribe using the room ID. The exact connection ID is inferred from the verified bearer, not supplied by the client. Event bodies contain only the room, message and selected object IDs. A successful callback acknowledges delivery, not completion. The client claims the request, reads the current canvas or uses its captured selection, makes a permitted edit or proposes a change according to board policy, then replies to the claim. Stable claim, edit and reply identifiers prevent repeated work on duplicate notifications. Bot replies and ordinary canvas changes do not generate new mention events.

The existing durable inbox is the delivery source. A post-response first attempt plus the cron's bounded Redis reconciliation covers transient failures and abrupt shutdown. Events are at least once, and duplicate retries keep the same event ID. The event protocol offers no replay cursor; clients can use the inbox tools to recover pending requests. A rotated, expired or revoked room connection is checked again before delivery.

## Enabling

- `JAZZBOARD_AGENT_MENTIONS_ENABLED=1` enables the composer and inbox tools under the existing remote MCP feature.
- `JAZZBOARD_MENTION_CALLBACK_ORIGIN` is a single reviewed HTTPS origin. Leaving it blank disables webhook registration and delivery. Redis is required to register events.
- The callback URL must be on that exact origin and must pass a signed verification challenge. The outbound transport pins a public IPv4 DNS result and verifies the original hostname over TLS. It does not follow redirects.
- Match the reviewed bot client to its callback origin. The ChatGPT plugin authentication contract does not accept custom API keys. An authenticated ChatGPT plugin therefore needs an OAuth-compatible guest-link flow that issues the same room-scoped permissions, not a public or unscoped inbox. This patch does not implement that linking flow or change existing guest access.
- Verify a real plugin subscription, callback, triggered action and on-board reply in a disposable room before enabling production. No production enablement is included.

The Redis integration test can run against an isolated test instance via `JAZZBOARD_MENTION_REDIS_TEST_URL`. Its receiver fixture verifies Standard Webhooks signatures and never sends traffic to a third-party callback.

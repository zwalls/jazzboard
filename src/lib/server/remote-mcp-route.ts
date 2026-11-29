import {
  classifyInboundRequest,
  isInitializeRequest,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "mcp-handler";

import { errorResponse, json, readJsonBody } from "@/lib/server/http";
import { authenticateRemoteMcp, noteRemoteMcpPresence } from "@/lib/server/remote-mcp-auth";
import { loadRemoteMcpConfiguration } from "@/lib/server/remote-mcp-config";
import { readRemoteMcpRoom, registerRemoteMcpTools } from "@/lib/server/remote-mcp-tools";

function makeRemoteMcpRoute() {
  const config = loadRemoteMcpConfiguration();
  if (!config) return null;

  const handler = createMcpHandler((server) => registerRemoteMcpTools(server, config), {
    serverInfo: { name: "Jazzboard", version: "1.0.0" },
    maxSubscriptions: 0,
    telemetry: false,
  });
  return { config, handler };
}

let route: ReturnType<typeof makeRemoteMcpRoute> | undefined;

function presenceRpcId(request: Request, body: unknown) {
  if (!isJSONRPCRequest(body)) return;
  if (isInitializeRequest(body)) return body.id;
  if (body.method !== "server/discover" && body.method !== "tools/list") return;

  // The modern protocol can start with discovery or a tool list. Leave the
  // transport's protocol and header validation in charge of accepting it.
  const classification = classifyInboundRequest({
    httpMethod: request.method,
    protocolVersionHeader: request.headers.get("mcp-protocol-version") ?? undefined,
    mcpMethodHeader: request.headers.get("mcp-method") ?? undefined,
    mcpNameHeader: request.headers.get("mcp-name") ?? undefined,
    body,
  });
  if (classification.kind === "modern") return body.id;
}

async function rpcSucceeded(response: Response, id: string | number) {
  if (!response.ok) return false;
  const body = await response.clone().text();
  const messages = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5))
    : [body];
  return messages.some((message) => {
    if (!message.trim()) return false;
    const value: unknown = JSON.parse(message);
    return isJSONRPCResultResponse(value) && value.id === id;
  });
}

export async function handleRemoteMcp(request: Request): Promise<Response> {
  const current = route ??= makeRemoteMcpRoute();
  if (!current || new URL(request.url).origin !== current.config.resource.origin) {
    return json({ error: "Not found." }, { status: 404 });
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== current.config.resource.origin) {
    return json({ error: "Origin not allowed." }, { status: 403 });
  }

  try {
    const auth = await authenticateRemoteMcp(request, current.config.resource);
    if (!auth) {
      return json({ error: "A valid Jazzboard MCP room connection is required." }, {
        status: 401, headers: { "WWW-Authenticate": 'Bearer realm="Jazzboard MCP"' },
      });
    }

    let bounded = request;
    let presenceId: string | number | undefined;
    if (request.method === "POST") {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") ?? "")) {
        return json({ error: "Expected application/json." }, { status: 415 });
      }
      const parsed = await readJsonBody(request, { maximumBytes: 256 * 1024 });
      presenceId = presenceRpcId(request, parsed);
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      bounded = new Request(request.url, {
        method: request.method, headers, body: JSON.stringify(parsed), signal: request.signal,
      });
    }
    const response = await current.handler(Object.assign(bounded, { auth }));
    const roomId = auth.extra?.roomId;
    if (presenceId !== undefined && typeof roomId === "string") {
      try {
        if (await rpcSucceeded(response, presenceId)) {
          await readRemoteMcpRoom(auth, roomId);
          await noteRemoteMcpPresence(current.config.resource, roomId, auth);
        }
      } catch {
        // Presence is optional. The MCP transport still owns its response.
      }
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    return errorResponse(error);
  }
}

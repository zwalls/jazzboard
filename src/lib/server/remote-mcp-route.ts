import { isInitializeRequest, isJSONRPCRequest, isJSONRPCResultResponse } from "@modelcontextprotocol/server";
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

async function initialized(response: Response, id: string | number) {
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
    let initializeId: string | number | undefined;
    if (request.method === "POST") {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") ?? "")) {
        return json({ error: "Expected application/json." }, { status: 415 });
      }
      const parsed = await readJsonBody(request, { maximumBytes: 256 * 1024 });
      if (isJSONRPCRequest(parsed) && isInitializeRequest(parsed)) initializeId = parsed.id;
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      bounded = new Request(request.url, {
        method: request.method, headers, body: JSON.stringify(parsed), signal: request.signal,
      });
    }
    const response = await current.handler(Object.assign(bounded, { auth }));
    const roomId = auth.extra?.roomId;
    if (initializeId !== undefined && typeof roomId === "string") {
      try {
        if (await initialized(response, initializeId)) {
          await readRemoteMcpRoom(auth, roomId);
          await noteRemoteMcpPresence(current.config.resource, roomId, auth);
        }
      } catch {
        // Presence is optional. The MCP transport still owns its handshake response.
      }
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    return errorResponse(error);
  }
}

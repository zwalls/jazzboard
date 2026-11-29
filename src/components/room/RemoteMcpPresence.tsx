"use client";

import { useEffect, useState } from "react";

import { apiRequest, JazzboardApiError } from "@/lib/client/api";
import type { RoomState } from "@/lib/domain/types";

import { AgentAvatar } from "./AgentAvatar";
import styles from "./room.module.css";

type Presence = { participantId: string; remainingMs: number };
const POLL_MS = 4_000;

export function RemoteMcpPresence({ room }: { room: RoomState }) {
  const roomId = room.id;
  const [activeIds, setActiveIds] = useState<string[]>([]);

  useEffect(() => {
    const abort = new AbortController();
    let active: Array<{ participantId: string; deadline: number }> = [];
    let expiry: number | undefined;
    let poll: number | undefined;

    function publish() {
      window.clearTimeout(expiry);
      const now = performance.now();
      active = active.filter(({ deadline }) => deadline > now);
      setActiveIds(active.map(({ participantId }) => participantId));
      if (active.length) {
        expiry = window.setTimeout(publish, Math.min(...active.map(({ deadline }) => deadline - now)));
      }
    }

    async function refresh() {
      if (!document.hidden) {
        const startedAt = performance.now();
        try {
          const response = await apiRequest<{ agents: Presence[] }>(
            `/api/rooms/${encodeURIComponent(roomId)}/mcp-presence`,
            { signal: abort.signal },
          );
          if (abort.signal.aborted) return;
          active = response.agents.map(({ participantId, remainingMs }) => ({
            participantId,
            // Use the server's remaining lifetime and subtract the observed round trip.
            deadline: startedAt + remainingMs,
          }));
          publish();
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof JazzboardApiError && [401, 403, 404].includes(error.status)) {
            active = [];
            publish();
          }
        }
      }
      poll = window.setTimeout(() => void refresh(), POLL_MS);
    }

    void refresh();
    return () => {
      abort.abort();
      window.clearTimeout(expiry);
      window.clearTimeout(poll);
    };
  }, [roomId]);

  return activeIds.map((id) => {
    const participant = room.participants[id];
    if (!participant) return null;
    return (
      <div className={styles.presenceRow} data-testid="remote-mcp-agent" key={id}>
        <AgentAvatar displayName={participant.displayName} participantColor={participant.color} size={31} />
        <div>
          <strong>{participant.displayName}’s agent</strong>
          <span>Remote MCP</span>
        </div>
        <span className={styles.agentBadge}>active</span>
      </div>
    );
  });
}

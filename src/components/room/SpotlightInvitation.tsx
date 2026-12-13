"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";

import { SPOTLIGHT_INVITATION_MS } from "@/lib/domain/spotlight-invitation";
import type { ActorKind } from "@/lib/domain/types";
import styles from "./room.module.css";

const OBSERVE_MS = 125;
const INITIAL_SECONDS = Math.ceil(SPOTLIGHT_INVITATION_MS / 1_000);

function canDecline(button: HTMLButtonElement | null): boolean {
  if (document.visibilityState !== "visible" || !button?.isConnected || button.disabled) return false;
  const { x, y, width, height } = button.getBoundingClientRect();
  return width > 0 && height > 0
    && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}

/** Mounted once per invitation generation. Private Follow does not use this clock. */
export function SpotlightInvitation({
  presenterName, presenterColor, target, onFollow, onDecline, onFollowError,
}: {
  presenterName: string;
  presenterColor: string;
  target: ActorKind;
  onFollow: () => Promise<unknown>;
  onDecline: (settling?: Promise<unknown>) => void;
  onFollowError: (error: unknown) => void;
}) {
  const declineButton = useRef<HTMLButtonElement>(null);
  const phase = useRef<"offered" | "joining" | "manual" | "declined">("offered");
  const joining = useRef<Promise<unknown> | null>(null);
  const mounted = useRef(false);
  const [seconds, setSeconds] = useState(INITIAL_SECONDS);
  const [status, setStatus] = useState<"offered" | "joining" | "manual">("offered");

  function follow(explicit: boolean) {
    if (phase.current === "joining" || phase.current === "declined") return;
    phase.current = "joining";
    setStatus("joining");
    const request = onFollow();
    joining.current = request;
    void request.catch((error: unknown) => {
      if (!mounted.current || phase.current !== "joining") return;
      phase.current = "manual";
      setStatus("manual");
      if (explicit) onFollowError(error);
    }).finally(() => {
      if (joining.current === request) joining.current = null;
    });
  }
  const autoFollow = useEffectEvent(() => follow(false));

  useEffect(() => {
    mounted.current = true;
    let offeredSince: number | null = null;
    let lastSample: number | null = null;
    let shown = INITIAL_SECONDS;
    let timer: number | undefined;
    function renderSeconds(value: number) {
      if (value === shown) return;
      shown = value;
      setSeconds(value);
    }
    function reset() {
      offeredSince = null;
      lastSample = null;
      renderSeconds(INITIAL_SECONDS);
    }
    function sample() {
      timer = undefined;
      if (phase.current !== "offered") return;
      const now = performance.now();
      if (!canDecline(declineButton.current)) reset();
      else {
        // A blocked tab or an unobserved long main-thread stall is not an opportunity to decline.
        if (offeredSince === null || lastSample === null || now - lastSample > 2 * OBSERVE_MS) {
          offeredSince = now;
        }
        lastSample = now;
        const elapsed = now - offeredSince;
        if (elapsed >= SPOTLIGHT_INVITATION_MS) {
          autoFollow();
          return;
        }
        renderSeconds(Math.ceil((SPOTLIGHT_INVITATION_MS - elapsed) / 1_000));
      }
      if (document.visibilityState === "visible") timer = window.setTimeout(sample, OBSERVE_MS);
    }
    function visibilityChanged() {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (phase.current !== "offered") return;
      reset();
      if (document.visibilityState === "visible") timer = window.setTimeout(sample, OBSERVE_MS);
    }
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      mounted.current = false;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, []);

  return (
    <div className={styles.spotlightInvite} role="status" aria-live="polite">
      <span className={styles.pulseDot} style={{ background: presenterColor }} />
      <div>
        <strong>{presenterName} is spotlighting their {target}</strong>
        <span>{status === "joining" ? "Joining Spotlight…" : status === "manual" ? "Follow or decline." : `Following in ${seconds}…`}</span>
      </div>
      <button onClick={() => follow(true)} disabled={status === "joining"}>Follow now</button>
      <button
        ref={declineButton}
        className={styles.secondaryButton}
        onClick={() => {
          phase.current = "declined";
          onDecline(joining.current ?? undefined);
        }}
      >
        Decline
      </button>
    </div>
  );
}

import { expect, test } from "@playwright/test";

import { createRoomViaApi, joinRoomViaApi, jsonBody } from "./helpers";
import type { Spotlight } from "../src/lib/domain/types";

test("shows a late polling invitation before auto-follow and lets the recipient decline", async ({ browser, page }) => {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  const host = await createRoomViaApi(page.request, "Presenter", "Late Spotlight invitation");
  const recipient = await browser.newContext({ baseURL: origin });
  try {
    const member = await joinRoomViaApi(recipient.request, {
      code: host.room.code, displayName: "Recipient", role: "participant",
    });
    const viewer = await recipient.newPage();
    const endpoint = `/api/rooms/${encodeURIComponent(host.room.id)}`;
    let heldCount = 0;
    await viewer.route((url) => url.pathname === endpoint, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const result = await response.json();
      const spotlight: Spotlight | null = result.room?.spotlight ?? null;
      if (spotlight && heldCount === 0) {
        heldCount += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, spotlight.autoFollowAt + 350 - Date.now())));
      }
      await route.fulfill({ response });
    });
    const joins: string[] = [];
    viewer.on("request", (request) => {
      if (request.method() !== "POST" || new URL(request.url()).pathname !== endpoint + "/spotlight") return;
      const change = request.postDataJSON();
      if (change.action === "join") joins.push(change.expectedInvitation?.invitationId);
    });
    await viewer.goto(`/room/${encodeURIComponent(host.room.id)}`);
    await expect(viewer.getByTestId("jazzboard-canvas")).toBeVisible({ timeout: 20_000 });
    await expect(viewer.getByLabel("Connection: Synced")).toBeVisible({ timeout: 12_000 });
    const created = await jsonBody<{ room: { spotlight: Spotlight } }>(await page.request.post(endpoint + "/spotlight", {
      data: { action: "start", target: "human" },
    }));
    const invitation = viewer.getByText("Presenter is spotlighting their human");
    await expect(invitation).toBeVisible({ timeout: 10_000 });
    expect(Date.now()).toBeGreaterThan(created.room.spotlight.autoFollowAt);
    expect(heldCount).toBe(1);
    const firstSaw = Date.now();
    const decline = viewer.getByRole("button", { name: "Decline" });
    await expect(decline).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, firstSaw + 4_300 - Date.now())));
    expect(joins).toEqual([]);
    await expect(decline).toBeEnabled();
    await decline.click();
    await expect(viewer.getByRole("button", { name: /Rejoin Presenter’s Spotlight/ })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, firstSaw + 5_400 - Date.now())));
    expect(joins).toEqual([]);
    const response = await recipient.request.get(endpoint, {
      headers: { "x-jazzboard-client-capabilities": "split-state-v1" },
    });
    const state = await jsonBody<{ room: { spotlight: Spotlight } }>(response);
    expect(state.room.spotlight.followingParticipantIds).not.toContain(member.participantId);
    await viewer.getByRole("button", { name: /Rejoin Presenter’s Spotlight/ }).click();
    await expect(viewer.getByText("Spotlight: Presenter’s human")).toBeVisible();
    expect(joins).toEqual([created.room.spotlight.invitationId]);
  } finally {
    await recipient.close();
  }
});

test("waits for a pending decline before rejoining the same invitation", async ({ browser, page }) => {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  const host = await createRoomViaApi(page.request, "Presenter", "Spotlight request ordering");
  const recipient = await browser.newContext({ baseURL: origin });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  try {
    const member = await joinRoomViaApi(recipient.request, {
      code: host.room.code, displayName: "Recipient", role: "participant",
    });
    const viewer = await recipient.newPage();
    const endpoint = `/api/rooms/${encodeURIComponent(host.room.id)}`;
    const requests: { action: string; expectedInvitation?: { invitationId: string } }[] = [];
    let held = false;
    await viewer.route(origin + endpoint + "/spotlight", async (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (!held && body.action === "join") {
        held = true;
        await hold;
      }
      await route.continue();
    });
    await viewer.goto(`/room/${encodeURIComponent(host.room.id)}`);
    await expect(viewer.getByTestId("jazzboard-canvas")).toBeVisible({ timeout: 20_000 });
    const started = await jsonBody<{ room: { spotlight: Spotlight } }>(await page.request.post(endpoint + "/spotlight", {
      data: { action: "start", target: "human" },
    }));
    await viewer.getByRole("button", { name: "Follow now" }).click();
    await expect.poll(() => held).toBe(true);
    await viewer.getByRole("button", { name: "Decline" }).click();
    const rejoin = viewer.getByRole("button", { name: /Rejoin Presenter’s Spotlight/ });
    await expect(rejoin).toBeDisabled();
    const target = await rejoin.boundingBox();
    if (!target) throw new Error("Waiting Rejoin button should be visible.");
    await viewer.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
    expect(requests.map(({ action }) => action)).toEqual(["join"]);

    release();
    await expect(rejoin).toBeEnabled();
    await rejoin.click();
    await expect(viewer.getByText("Spotlight: Presenter’s human")).toBeVisible();
    expect(requests.map(({ action }) => action)).toEqual(["join", "leave", "join"]);
    expect(requests.map(({ expectedInvitation }) => expectedInvitation?.invitationId))
      .toEqual(Array(3).fill(started.room.spotlight.invitationId));
    const response = await recipient.request.get(endpoint, {
      headers: { "x-jazzboard-client-capabilities": "split-state-v1" },
    });
    const state = await jsonBody<{ room: { spotlight: Spotlight } }>(response);
    expect(state.room.spotlight.followingParticipantIds).toContain(member.participantId);
  } finally {
    release();
    await recipient.close();
  }
});

import { expect, type Page } from "@playwright/test";

type LocalFirstPollTrace = { started: number; completed: number };
type LocalFirstTestWindow = Window & { __localFirstPollTrace?: LocalFirstPollTrace };

export async function installLocalFirstPollTrace(page: Page, roomId: string) {
  await page.addInitScript(({ roomPath }) => {
    const trace: LocalFirstPollTrace = { started: 0, completed: 0 };
    (window as LocalFirstTestWindow).__localFirstPollTrace = trace;

    // Observe only room reads started synchronously by the fallback cadence.
    // Initial hydration, presence, and socket-triggered reads do not warm it.
    const browserWindow: Window = window;
    const setInterval = browserWindow.setInterval.bind(browserWindow);
    let intervalDepth = 0;
    browserWindow.setInterval = (handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms !== 5_000 || typeof handler !== "function") return setInterval(handler, ms, ...args);
      return setInterval((...values: unknown[]) => {
        intervalDepth += 1;
        try {
          handler.apply(window, values);
        } finally {
          intervalDepth -= 1;
        }
      }, ms, ...args);
    };

    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (intervalDepth === 0) return fetch(input, init);
      const request = input instanceof Request ? input : null;
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      let isRoomPoll = false;
      try {
        const url = new URL(request?.url ?? String(input), window.location.href);
        isRoomPoll = method === "GET" && url.origin === window.location.origin && url.pathname === roomPath;
      } catch {
        // Leave failures for malformed requests to the original fetch.
      }
      const sequence = isRoomPoll ? ++trace.started : 0;
      const response = fetch(input, init);
      if (sequence) {
        void response.then(async (result) => {
          if (!result.ok) return;
          await result.clone().arrayBuffer();
          trace.completed = Math.max(trace.completed, sequence);
        }).catch(() => undefined);
      }
      return response;
    };
  }, { roomPath: "/api/rooms/" + encodeURIComponent(roomId) });
}

export async function readLocalFirstPollTrace(page: Page) {
  return page.evaluate(() => {
    const trace = (window as LocalFirstTestWindow).__localFirstPollTrace;
    if (!trace) throw new Error("The local-first poll observer was not installed.");
    return { ...trace };
  });
}

export async function waitForLocalFirstCadence(page: Page) {
  await expect.poll(async () =>
    (await page.getByLabel("Connection: Live").isVisible()) ||
    (await readLocalFirstPollTrace(page)).completed > 0,
  {
    message: "wait for a healthy socket or the first completed fallback room read before the gesture",
    timeout: 12_000,
  }).toBe(true);
}

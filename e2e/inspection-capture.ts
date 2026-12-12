import type { Page } from "@playwright/test";

export type InspectionFrame = {
  previewId: string;
  expiresAt: number;
  validation: { token: string; activeSelector: string };
  screenshotClip: { x: number; y: number; width: number; height: number };
};

// Only for isolated browser hosts. Re-run the same revision-guarded request
// once on lease loss, never on a pixel failure, a tool error or a missing token.
export async function captureInspection<Frame extends InspectionFrame, Pixels>(
  page: Page,
  frame: () => Promise<Frame>,
  capture: (preview: Frame, checkLease: () => Promise<void>) => Promise<Pixels>,
) {
  const invalidated = new Error("Inspection invalidated twice; no valid pixels.");
  let previousToken: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const preview = await frame();
    const { validation, previewId, expiresAt } = preview;
    if (!validation?.token || validation.token !== previewId || previewId === previousToken ||
      validation.activeSelector !== `[data-canvas-inspection-token="${previewId}"]` || !Number.isFinite(expiresAt)) {
      throw new Error("Missing or invalid inspection lease.");
    }
    previousToken = previewId;
    const checkLease = async () => {
      const active = await page.evaluate(({ selector, deadline }) => {
        const owners = document.querySelectorAll("[data-canvas-inspection-token]");
        if (owners.length && (owners.length !== 1 || !owners[0].matches(selector))) {
          throw new Error("Another inspection owns the camera.");
        }
        return Date.now() < deadline && owners.length === 1;
      }, { selector: validation.activeSelector, deadline: expiresAt });
      if (!active) throw invalidated;
    };
    try {
      await checkLease();
      const pixels = await capture(preview, checkLease);
      await checkLease();
      return { preview, pixels };
    } catch (error) {
      if (error !== invalidated) throw error;
    }
  }
  throw invalidated;
}

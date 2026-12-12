import { describe, expect, it } from "vitest";
import { segmentIntersectsBounds } from "./connector-routing";
import type { CanvasBounds, Point } from "./types";

function tupleClip(start: Point, end: Point, bounds: CanvasBounds): boolean {
  const minX = bounds.x;
  const minY = bounds.y;
  const maxX = bounds.x + bounds.width;
  const maxY = bounds.y + bounds.height;
  let minimum = 0;
  let maximum = 1;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  for (const [p, q] of [
    [-dx, start.x - minX],
    [dx, maxX - start.x],
    [-dy, start.y - minY],
    [dy, maxY - start.y],
  ] as const) {
    if (Math.abs(p) <= 0.001) {
      if (q < 0) return false;
      continue;
    }
    const ratio = q / p;
    if (p < 0) minimum = Math.max(minimum, ratio);
    else maximum = Math.min(maximum, ratio);
    if (minimum > maximum) return false;
  }
  return true;
}

describe("connector segment clipping", () => {
  const box = { x: 0, y: 0, width: 10, height: 10 };
  it.each([
    ["travel along the closed edge", { x: -8, y: 0 }, { x: 11, y: 0 }, true],
    ["touch the corner only", { x: -1, y: 1 }, { x: 1, y: -1 }, true],
    ["miss the corner narrowly", { x: -1, y: 1 }, { x: 1, y: -1 - 1e-9 }, false],
    ["stop at the right edge", { x: 11, y: 5 }, { x: 10, y: 5 }, true],
    ["zero-length at signed zero", { x: -0, y: +0 }, { x: +0, y: -0 }, true],
    ["zero-length just outside", { x: -Number.MIN_VALUE, y: 5 }, { x: -Number.MIN_VALUE, y: 5 }, false],
    ["outside, parallel at epsilon", { x: -0.0005, y: 5 }, { x: 0.0005, y: 5 }, false],
    ["outside, nonparallel just beyond epsilon", { x: -0.0005, y: 5 }, { x: 0.0005000000000000002, y: 5 }, true],
    ["outside, parallel in y at epsilon", { x: 5, y: -0.0005 }, { x: 5, y: 0.0005 }, false],
    ["outside, nonparallel in y just beyond epsilon", { x: 5, y: -0.0005 }, { x: 5, y: 0.0005000000000000002 }, true],
  ] as const)("%s", (_name, start, end, intersects) => {
    expect(segmentIntersectsBounds(start, end, box)).toBe(intersects);
  });

  it("matches the tuple clip for ordered extremes, degenerate bounds and IEEE-754 intermediates", () => {
    const starts = [
      { x: -Number.MAX_VALUE, y: Number.MAX_VALUE }, { x: Number.MAX_VALUE, y: -Number.MAX_VALUE },
      { x: -1e308, y: 1e308 }, { x: 1e308, y: -1e308 },
      { x: 1e20, y: -1e20 }, { x: -1e20, y: 1e20 },
      { x: 999_999.999, y: -1_000_000 }, { x: 1_000_000, y: -999_999.999 },
      { x: -0, y: -0 }, { x: +0, y: +0 },
      { x: Number.MIN_VALUE, y: -Number.MIN_VALUE }, { x: -0.0005, y: 0.0005000000000000002 },
      { x: -1, y: 1 }, { x: 1, y: -1 }, { x: 10, y: 10 }, { x: 0, y: 11 },
      { x: Infinity, y: 2 }, { x: 2, y: -Infinity }, { x: NaN, y: NaN },
    ];
    const boxes = [
      box,
      { x: -0, y: -0, width: 0, height: 0 },
      { x: -5, y: -5, width: 10, height: 10 },
      { x: 0, y: 0, width: -0, height: 10 },
      { x: 9, y: 9, width: 0, height: 1e-10 },
      { x: 999_999.999, y: -999_999.999, width: 0.001, height: 0.001 },
      { x: -1e20, y: -1e20, width: 1e5, height: 1e5 },
      { x: Number.MAX_VALUE, y: -1e308, width: 1e5, height: 1e5 },
      { x: 1e308, y: 1e308, width: Number.MAX_VALUE, height: Number.MAX_VALUE },
      { x: NaN, y: 0, width: 1, height: Infinity },
    ];
    for (const bounds of boxes) {
      for (const start of starts) {
        for (const end of starts) {
          expect(segmentIntersectsBounds(start, end, bounds)).toBe(tupleClip(start, end, bounds));
        }
      }
    }
  });
});

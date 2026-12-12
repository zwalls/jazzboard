import { describe, expect, it, vi } from "vitest";

import * as connectorRouting from "@/lib/domain/connector-routing";
import {
  materializeConnectorRoutes,
  normalizeConnectorRouting,
  resolveAffectedConnectorRoutes,
  resolveConnectorRoutes,
} from "@/lib/domain/connector-routing";
import type {
  ActorRef,
  CanvasObject,
  ConnectorObject,
  RoomState,
} from "@/lib/domain/types";

import { buildSemanticScene } from "./semantic-scene";

const actor: ActorRef = {
  participantId: "participant-scene",
  displayName: "Scene Builder",
  color: "violet",
  kind: "agent",
};

function base(id: string, zIndex: number) {
  return {
    id,
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    rotation: 0,
    zIndex,
    revision: 1,
    groupId: null,
    diagramIds: [],
    createdAt: 1,
    updatedAt: 1,
    createdBy: actor,
    lastEditedBy: actor,
  };
}

function shape(
  id: string,
  x: number,
  y: number,
  zIndex: number,
  width = 100,
  height = 80,
): Extract<CanvasObject, { kind: "shape" }> {
  return {
    ...base(id, zIndex),
    kind: "shape",
    x,
    y,
    width,
    height,
    shape: "rectangle",
    nodeType: "service",
    label: id,
    fill: "light-blue",
    stroke: "blue",
  };
}

function connector(
  id: string,
  startObjectId: string,
  endObjectId: string,
  zIndex: number,
): ConnectorObject {
  return {
    ...base(id, zIndex),
    kind: "connector",
    x: 100,
    y: 140,
    width: 400,
    height: 1,
    start: { x: 100, y: 140, objectId: startObjectId },
    end: { x: 500, y: 140, objectId: endObjectId },
    routing: normalizeConnectorRouting({ mode: "auto" }),
    direction: "end",
    label: "request",
    color: "black",
  };
}

function room(objects: readonly CanvasObject[]): RoomState {
  return {
    id: "room-scene",
    code: "SCENE1",
    title: "Semantic scene",
    stateRevision: 7,
    roomRevision: 5,
    createdAt: 1,
    updatedAt: 2,
    participants: {},
    objects: Object.fromEntries(objects.map((object) => [object.id, object])),
    diagrams: {},
    leases: {},
    spotlight: null,
    agentEditPolicy: "live",
    reviewProposals: [],
  };
}

describe("buildSemanticScene", () => {
  it("indexes every object kind in stable z-index and semantic-ID order", () => {
    const text: CanvasObject = {
      ...base("text", 2),
      kind: "text",
      content: "Semantic",
      color: "black",
      size: "m",
      align: "middle",
    };
    const shapeB: CanvasObject = {
      ...shape("shape-b", 20, 20, 1),
      groupId: "group-b",
    };
    const imageA: CanvasObject = {
      ...base("image-a", 1),
      kind: "image",
      groupId: "group-b",
      url: "https://example.com/image.png",
      assetId: "asset-image",
      alt: "Diagram",
      mimeType: "image/png",
      sourceUrl: null,
      locked: false,
    };
    const draw: CanvasObject = {
      ...base("draw", 3),
      kind: "draw",
      points: [{ x: 0, y: 0 }, { x: 30, y: 20 }],
      color: "red",
      size: "m",
    };
    const edge = connector("edge", shapeB.id, imageA.id, 4);
    const scene = buildSemanticScene(room([draw, edge, text, shapeB, imageA]));

    expect(scene.roomId).toBe("room-scene");
    expect(scene.roomRevision).toBe(5);
    expect(scene.objects.map(({ object }) => object.id)).toEqual([
      "image-a",
      "shape-b",
      "text",
      "draw",
      "edge",
    ]);
    expect(scene.objects.map(({ object }) => object.kind)).toEqual([
      "image",
      "shape",
      "text",
      "draw",
      "connector",
    ]);
    expect(scene.objectsById.draw.object).toBe(draw);
    expect(Object.keys(scene.groupMembers)).toEqual(["group-b"]);
    expect(scene.groupMembers["group-b"]).toEqual(["image-a", "shape-b"]);
  });

  it("derives rotated rectangular and local-point drawing bounds in page space", () => {
    const rotatedShape: CanvasObject = {
      ...shape("rotated", 10, 20, 1, 100, 40),
      rotation: Math.PI / 2,
    };
    const draw: CanvasObject = {
      ...base("draw", 2),
      kind: "draw",
      x: 100,
      y: 200,
      rotation: Math.PI / 2,
      points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 20 }],
      color: "red",
      size: "m",
    };
    const scene = buildSemanticScene(room([draw, rotatedShape]));

    expect(scene.objectsById.rotated.bounds.x).toBeCloseTo(40);
    expect(scene.objectsById.rotated.bounds.y).toBeCloseTo(-10);
    expect(scene.objectsById.rotated.bounds.width).toBeCloseTo(40);
    expect(scene.objectsById.rotated.bounds.height).toBeCloseTo(100);
    expect(scene.objectsById.draw.bounds.x).toBeCloseTo(77.75);
    expect(scene.objectsById.draw.bounds.y).toBeCloseTo(197.75);
    expect(scene.objectsById.draw.bounds.width).toBeCloseTo(24.5);
    expect(scene.objectsById.draw.bounds.height).toBeCloseTo(14.5);
    expect(scene.bounds?.x).toBeCloseTo(40);
    expect(scene.bounds?.y).toBeCloseTo(-10);
    expect(scene.bounds?.width).toBeCloseTo(62.25);
    expect(scene.bounds?.height).toBeCloseTo(222.25);
  });

  it("returns null scene bounds and an empty group index for an empty room", () => {
    const scene = buildSemanticScene(room([]));

    expect(scene.objects).toEqual([]);
    expect(scene.objectsById).toEqual({});
    expect(scene.bounds).toBeNull();
    expect(scene.groupMembers).toEqual({});
    expect(scene.connectorRoutes).toEqual({});
  });

  it("materializes persisted connector paths without resolving a new obstacle-aware route", () => {
    const left = shape("left", 0, 100, 1);
    const blocker = shape("blocker", 250, 100, 2);
    const right = shape("right", 500, 100, 3);
    const edge = connector("edge", left.id, right.id, 4);
    const source = room([left, blocker, right, edge]);
    const materialized = materializeConnectorRoutes(source).edge;
    const resolved = resolveConnectorRoutes(source).edge;
    const scene = buildSemanticScene(source);

    expect(resolved.routing.kind).toBe("elbow");
    expect(resolved.points.length).toBeGreaterThan(2);
    expect(materialized.routing).toMatchObject({ mode: "auto", kind: "straight" });
    expect(materialized.points).toEqual([
      { x: edge.start.x, y: edge.start.y },
      { x: edge.end.x, y: edge.end.y },
    ]);
    expect(scene.connectorRoutes.edge).toEqual(materialized);
    expect(scene.connectorRoutes.edge.candidateCount).toBe(1);
    expect(scene.connectorRoutes.edge.collisionObjectIds).toEqual([]);
    expect(scene.objectsById.edge.bounds).toEqual(materialized.bounds);
  });

  it("resolves only explicit optimistic connector dependencies against local node overrides", () => {
    const left = shape("left", 0, 100, 1);
    const right = shape("right", 500, 100, 2);
    const edge = connector("edge", left.id, right.id, 3);
    const movedLeft = { ...left, x: 160, y: 260 };
    const optimisticRoom = room([movedLeft, right, edge]);

    const authoritativeProjection = buildSemanticScene(optimisticRoom);
    const expected = resolveAffectedConnectorRoutes(optimisticRoom, new Set([edge.id])).edge;
    const optimisticProjection = buildSemanticScene(optimisticRoom, {
      optimisticConnectorIds: new Set([edge.id]),
    });

    expect(authoritativeProjection.connectorRoutes.edge.start).toEqual(edge.start);
    expect(optimisticProjection.connectorRoutes.edge).toEqual(expected);
    expect(optimisticProjection.connectorRoutes.edge.start).not.toEqual(edge.start);
    expect(optimisticProjection.connectorRoutes.edge.start.objectId).toBe(left.id);
    expect(optimisticProjection.objectsById.edge.bounds).toEqual(expected.bounds);
  });

  it("keeps group keys and members deterministic across room insertion orders", () => {
    const a: CanvasObject = { ...shape("a", 0, 0, 3), groupId: "group-z" };
    const b: CanvasObject = { ...shape("b", 0, 0, 1), groupId: "group-z" };
    const c: CanvasObject = { ...shape("c", 0, 0, 2), groupId: "group-a" };

    const first = buildSemanticScene(room([a, b, c]));
    const second = buildSemanticScene(room([c, a, b]));

    expect(first.groupMembers).toEqual({
      "group-a": ["c"],
      "group-z": ["b", "a"],
    });
    expect(second.groupMembers).toEqual(first.groupMembers);
    expect(second.objects.map(({ object }) => object.id)).toEqual(
      first.objects.map(({ object }) => object.id),
    );
  });
});

describe("shared semantic scene projection", () => {
  it("reuses unchanged object bounds and routes while recomputing exact scene indexes and aggregate bounds", () => {
    const a = shape("a", 0, 0, 1);
    const b = shape("b", 500, 0, 2);
    const extreme = { ...shape("extreme", 2000, 0, 4), groupId: "removed-group" };
    const edge = connector("edge", a.id, b.id, 3);
    const initial = room([a, b, edge, extreme]);
    const previous = buildSemanticScene(initial);
    const next = room([a, b, edge]);
    const shared = buildSemanticScene(next, {}, previous);
    expect(shared).toEqual(buildSemanticScene(next));
    expect(shared.objectsById.a).toBe(previous.objectsById.a);
    expect(shared.objectsById.b.bounds).toBe(previous.objectsById.b.bounds);
    expect(shared.connectorRoutes.edge).toBe(previous.connectorRoutes.edge);
    expect(shared.objectsById.edge).toBe(previous.objectsById.edge);
    expect(shared.objectsById.extreme).toBeUndefined();
    expect(shared.groupMembers["removed-group"]).toBeUndefined();
    expect(shared.bounds!.width).toBeLessThan(previous.bounds!.width);
  });

  it("observes same-revision optimistic geometry and recomputes connector target-dependent elbows", () => {
    const a = shape("a", 0, 0, 1);
    const b = shape("b", 500, 0, 2);
    const edge = {
      ...connector("edge", a.id, b.id, 3),
      routing: normalizeConnectorRouting({ mode: "elbow", elbowMidPoint: 0.4 }),
    };
    const initial = room([a, b, edge]);
    const previous = buildSemanticScene(initial);
    const moved = { ...a, x: 700, y: 300, rotation: Math.PI / 4 };
    const next = room([moved, b, edge]);
    const shared = buildSemanticScene(next, {}, previous);
    expect(shared).toEqual(buildSemanticScene(next));
    expect(shared.objectsById.a).not.toBe(previous.objectsById.a);
    expect(shared.objectsById.a.bounds).not.toEqual(previous.objectsById.a.bounds);
    expect(shared.objectsById.a.object.revision).toBe(previous.objectsById.a.object.revision);
    expect(shared.objectsById.b).toBe(previous.objectsById.b);
    expect(shared.connectorRoutes.edge.points).not.toEqual(previous.connectorRoutes.edge.points);
    expect(shared.connectorRoutes.edge).not.toBe(previous.connectorRoutes.edge);
  });

  it.each(["start", "end"] as const)(
    "rebuilds a persisted elbow when its %s endpoint record is removed and replaced",
    (endpoint) => {
      const start = { ...shape("start", 0, 100, 1), rotation: Math.PI / 6 };
      const end = { ...shape("end", 500, 100, 2), rotation: -Math.PI / 6 };
      const edge = {
        ...connector("edge", start.id, end.id, 3),
        routing: normalizeConnectorRouting({ mode: "elbow", elbowMidPoint: 0.4 }),
      };
      const prior = buildSemanticScene(room([start, end, edge]));
      const departed = endpoint === "start" ? start : end;
      const retained = endpoint === "start" ? end : start;
      const withoutEndpoint = room([retained, edge]);
      const missing = buildSemanticScene(withoutEndpoint, {}, prior);
      expect(missing).toEqual(buildSemanticScene(withoutEndpoint));
      expect(missing.connectorRoutes.edge.points).not.toEqual(prior.connectorRoutes.edge.points);

      // A new incarnation can arrive at the same ID and revision. Its shape
      // changes the elbow even though the connector record is still shared.
      const replacement = { ...departed, rotation: -departed.rotation, createdAt: 2 };
      const withReplacement = room([retained, replacement, edge]);
      const replaced = buildSemanticScene(withReplacement, {}, missing);
      expect(replaced).toEqual(buildSemanticScene(withReplacement));
      expect(replaced.connectorRoutes.edge.points).not.toEqual(missing.connectorRoutes.edge.points);
      expect(replaced.connectorRoutes.edge.points).not.toEqual(prior.connectorRoutes.edge.points);
    },
  );

  it("does not preserve speculative routes after protection ends or reuse routes across lane changes", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const edge = connector("edge", a.id, b.id, 3);
    const next = room([{ ...a, x: 160, y: 260 }, b, edge]);
    const options = { optimisticConnectorIds: new Set([edge.id]) };
    const previous = buildSemanticScene(next, options);
    const settled = buildSemanticScene(next, {}, previous);
    expect(settled).toEqual(buildSemanticScene(next));
    expect(settled.connectorRoutes.edge.start).toEqual(edge.start);
    expect(settled.connectorRoutes.edge).not.toBe(previous.connectorRoutes.edge);
    const parallel = room([...Object.values(next.objects), connector("edge-2", a.id, b.id, 4)]);
    const projected = buildSemanticScene(parallel, options, previous);
    expect(projected).toEqual(buildSemanticScene(parallel, options));
  });

  it("skips rebuilding untouched persisted routes in an active projection", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const edge = connector("edge", a.id, b.id, 3);
    const c = shape("c", 0, 500, 4);
    const d = shape("d", 500, 500, 5);
    const unrelated = connector("unrelated", c.id, d.id, 6);
    const options = { optimisticConnectorIds: new Set([edge.id]) };
    const prior = buildSemanticScene(room([a, b, c, d, edge, unrelated]), options);
    const next = room([{ ...a, y: 190 }, b, c, d, edge, unrelated]);
    const expected = buildSemanticScene(next, options);
    const materialize = vi.spyOn(connectorRouting, "materializeConnectorRoute");
    try {
      const projected = buildSemanticScene(next, options, prior);
      expect(projected).toEqual(expected);
      expect(projected.connectorRoutes.edge.start).not.toEqual(prior.connectorRoutes.edge.start);
      expect(projected.connectorRoutes.unrelated).toBe(prior.connectorRoutes.unrelated);
      expect(materialize).not.toHaveBeenCalled();
    } finally {
      materialize.mockRestore();
    }
  });

  it("accepts only opaque projection tokens and preserves the original connector order boundary", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const first = connector("first", a.id, b.id, 3);
    const second = connector("second", b.id, a.id, 4);
    const targets = new Set([first.id]);
    const project = (objects: CanvasObject[], token?: object) =>
      connectorRouting.projectAffectedConnectorRoutes(room(objects), targets, undefined, token);
    const foreign = { connectors: [first, second], ordered: [], lanes: {} };
    const initial = project([a, b, first, second], foreign);
    expect(initial.token).not.toBe(foreign);
    expect(Object.keys(initial.token)).toEqual([]);
    expect(Object.isFrozen(initial.token)).toBe(true);
    expect(initial.routes.second.laneIndex).toBe(1);
    initial.records.reverse();
    const stable = project([{ ...a, y: 80 }, b, first, second], initial.token);
    expect(stable.token).toBe(initial.token);
    const reordered = project([{ ...a, y: 80 }, b, second, first], stable.token);
    expect(reordered.token).not.toBe(stable.token);
    expect(reordered.routes).toEqual(stable.routes);
  });

  it("rechecks lane membership for a same-size, same-revision connector replacement and its undo", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const c = shape("c", 400, 400, 3);
    const first = connector("first", a.id, c.id, 5);
    const second = connector("second", b.id, a.id, 4);
    const options = { optimisticConnectorIds: new Set([first.id]) };
    const original = room([a, b, c, first, second]);
    const prior = buildSemanticScene(original, options);
    const rebound = { ...first, end: { ...first.end, objectId: b.id } };
    const next = room([a, b, c, rebound, second]);
    const projected = buildSemanticScene(next, options, prior);
    expect(prior.connectorRoutes.second.laneIndex).toBe(0);
    expect(projected.connectorRoutes.second.laneIndex).toBe(1);
    expect(projected).toEqual(buildSemanticScene(next, options));
    expect(buildSemanticScene(original, options, projected)).toEqual(prior);
    expect(Object.keys(projected.connectorRoutes)).toEqual([second.id, first.id]);
  });

  it("uses current diagram membership, obstacles and ports even when the connector order is shared", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const blocker = shape("blocker", 230, 70, 3, 120, 140);
    const edge = connector("edge", a.id, b.id, 4);
    const options = { optimisticConnectorIds: new Set([edge.id]) };
    const all = room([a, b, blocker, edge]);
    const prior = buildSemanticScene(all, options);
    const scoped = room([a, b, blocker, edge]);
    scoped.diagrams.d = {
      id: "d", title: "Pair", description: "", diagramType: "architecture", category: null, tags: [],
      memberObjectIds: [a.id, b.id], connectorIds: [edge.id],
      bounds: { x: 0, y: 0, width: 600, height: 180 },
      revision: 1, createdAt: 1, updatedAt: 1, createdBy: actor, lastEditedBy: actor,
    };
    const projected = buildSemanticScene(scoped, options, prior);
    expect(projected).toEqual(buildSemanticScene(scoped, options));
    expect(projected.connectorRoutes.edge.points).not.toEqual(prior.connectorRoutes.edge.points);
    const moved = room([{ ...a, x: 450, y: 600 }, b, blocker, edge]);
    const dragged = buildSemanticScene(moved, options, projected);
    expect(dragged).toEqual(buildSemanticScene(moved, options));
    expect(dragged.connectorRoutes.edge.start).not.toEqual(projected.connectorRoutes.edge.start);
    expect(buildSemanticScene(all, options, dragged)).toEqual(prior);
  });

  it("rebuilds an otherwise unchanged persisted route when its lane index changes", () => {
    const a = shape("a", 0, 100, 1);
    const b = shape("b", 500, 100, 2);
    const edge = connector("edge", a.id, b.id, 3);
    const c = shape("c", 0, 500, 4);
    const d = shape("d", 500, 500, 5);
    const untargeted = connector("untargeted", c.id, d.id, 6);
    const options = { optimisticConnectorIds: new Set([edge.id]) };
    const prior = buildSemanticScene(room([a, b, c, d, edge, untargeted]), options);
    const earlier = connector("earlier", c.id, d.id, 7);
    const next = room([a, b, c, d, edge, untargeted, earlier]);
    const projected = buildSemanticScene(next, options, prior);
    expect(prior.connectorRoutes.untargeted.laneIndex).toBe(0);
    expect(projected.connectorRoutes.untargeted.laneIndex).toBe(1);
    expect(projected).toEqual(buildSemanticScene(next, options));
  });
});

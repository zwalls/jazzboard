import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { DomainError } from "./errors";
import {
  connectorLabelPrimaryClearance,
  minimumLayoutGaps,
} from "./layout";
import { computeAffectedConnectorIds } from "./connector-dependencies";
import {
  CONNECTOR_ROUTING_BOUNDED_MAX_CANDIDATES,
  CONNECTOR_ROUTING_QUALITY_BATCH_LIMIT,
  commonBoundConnectorTranslation,
  connectorRouteBounds,
  materializeConnectorRoutes,
  normalizeConnectorRouting,
  resolveAffectedConnectorRoutes,
  translateAuthoredConnectorRouting,
  type ResolvedConnectorRoute,
} from "./connector-routing";
import { MAX_ROOM_REVIEW_PROPOSALS } from "./review";
import { vectorPathBounds } from "./vector-path";
import type {
  ActorKind,
  ActorRef,
  CanvasCommand,
  CanvasObject,
  CanvasBounds,
  Diagram,
  DiagramCommand,
  DiagramNodeType,
  LayoutCommand,
  LeaseOperation,
  ObjectLease,
  ObjectLeaseAcquireTarget,
  ObjectLeaseTokenTarget,
  NodeMetadata,
  NodeMetadataInput,
  Participant,
  RevertActivityRequest,
  RevertDiagramExpectation,
  RevertObjectExpectation,
  RoomActivity,
  RoomState,
  SemanticTransaction,
} from "./types";
import { roomBlobNamespace } from "@/lib/assets/private";
import {
  canonicalRoomAssetProxyPath,
  isRoomBlobPathname,
  parseRoomAssetProxyReference,
} from "@/lib/assets/policy";

export const LEASE_DURATION_MS = 4_000;

export function actorFor(participant: Participant, kind: ActorKind): ActorRef {
  return {
    participantId: participant.participantId,
    displayName: participant.displayName,
    color: participant.color,
    kind,
  };
}

function mutationActor(participant: Participant, kind: ActorKind, override?: ActorRef): ActorRef {
  if (!override) return actorFor(participant, kind);
  if (override.participantId !== participant.participantId || override.kind !== kind) {
    throw new DomainError("INVALID_OPERATION", "Mutation attribution must match the authorized participant and actor kind.");
  }
  return structuredClone(override);
}

export function requireParticipant(room: RoomState, participantId: string): Participant {
  const participant = room.participants[participantId];
  if (!participant) {
    throw new DomainError("FORBIDDEN", "This guest session is not a member of the room.");
  }
  return participant;
}

export function requireMutationRole(participant: Participant, actorKind: ActorKind): void {
  if (participant.role !== "participant") {
    throw new DomainError("FORBIDDEN", "Spectators cannot change the canvas.", {
      role: participant.role,
    });
  }
  if (actorKind === "agent" && participant.role !== "participant") {
    throw new DomainError("FORBIDDEN", "This session cannot connect an agent.");
  }
}

export function pruneExpiredLeases(room: RoomState, now: number): void {
  for (const [objectId, lease] of Object.entries(room.leases)) {
    if (lease.expiresAt <= now) delete room.leases[objectId];
  }
}

function getObject(room: RoomState, objectId: string): CanvasObject {
  const object = room.objects[objectId];
  if (!object) {
    throw new DomainError("OBJECT_NOT_FOUND", `Canvas object ${objectId} does not exist.`, {
      objectId,
    });
  }
  return object;
}

function verifyRevision(object: CanvasObject, expectedRevision: number): void {
  if (object.revision !== expectedRevision) {
    throw new DomainError(
      "REVISION_CONFLICT",
      `Canvas object ${object.id} changed from revision ${expectedRevision} to ${object.revision}.`,
      {
        objectId: object.id,
        expectedRevision,
        currentRevision: object.revision,
      },
    );
  }
}

const LEASE_OPERATION_PRESENT_PARTICIPLE: Readonly<Record<LeaseOperation, string>> = {
  move: "moving",
  resize: "resizing",
  edit: "editing",
  connect: "connecting",
  delete: "deleting",
  annotate: "annotating",
};

function verifyLease(
  room: RoomState,
  object: CanvasObject,
  actor: ActorRef,
  leaseId: string | undefined,
  now: number,
): void {
  const lease = room.leases[object.id];
  if (!lease || lease.expiresAt <= now) return;

  const ownsLease =
    lease.actor.participantId === actor.participantId &&
    lease.actor.kind === actor.kind &&
    (!leaseId || lease.leaseId === leaseId);
  if (ownsLease) return;

  throw new DomainError(
    "OBJECT_BUSY",
    `${lease.actor.displayName} is currently ${LEASE_OPERATION_PRESENT_PARTICIPLE[lease.operation]} this object.`,
    {
      objectId: object.id,
      actor: lease.actor,
      operation: lease.operation,
      currentRevision: object.revision,
      expiresAt: lease.expiresAt,
    },
  );
}

function touchRoom(room: RoomState, now: number): void {
  room.roomRevision += 1;
  room.stateRevision = (room.stateRevision ?? room.roomRevision - 1) + 1;
  room.updatedAt = now;
}

function touchCoordination(room: RoomState): void {
  room.stateRevision = (room.stateRevision ?? room.roomRevision) + 1;
}

function updateObject(object: CanvasObject, patch: Record<string, unknown>, actor: ActorRef, now: number): CanvasObject {
  const updated = {
    ...object,
    ...patch,
    id: object.id,
    kind: object.kind,
    revision: object.revision + 1,
    createdAt: object.createdAt,
    createdBy: object.createdBy,
    updatedAt: now,
    lastEditedBy: actor,
  } as CanvasObject;
  if (updated.kind === "path") {
    const noFill = updated.fill.trim().toLowerCase() === "none";
    const noStroke = updated.stroke.trim().toLowerCase() === "none";
    if (noFill && noStroke) {
      throw new DomainError("INVALID_OPERATION", "A path requires a visible fill or stroke.", { objectId: updated.id });
    }
    if (!noStroke && updated.strokeWidth <= 0) {
      throw new DomainError("INVALID_OPERATION", "A visible path stroke requires positive strokeWidth.", { objectId: updated.id });
    }
  }
  return updated;
}

function validateImageReference(room: RoomState, object: CanvasObject): void {
  if (object.kind !== "image") return;
  const reference = parseRoomAssetProxyReference(object.url);
  if (!reference) return;
  if (
    reference.roomId !== room.id ||
    (reference.pathname !== null &&
      !isRoomBlobPathname(roomBlobNamespace(room.id), reference.pathname))
  ) {
    throw new DomainError(
      "INVALID_OPERATION",
      "A room image must use this room's authenticated asset reference.",
      { objectId: object.id },
    );
  }
  object.url = canonicalRoomAssetProxyPath(reference);
}

const COMMON_PATCH_FIELDS = new Set([
  "semanticName",
  "semanticRole",
  "x",
  "y",
  "width",
  "height",
  "rotation",
  "zIndex",
  "groupId",
]);
const KIND_PATCH_FIELDS: Record<CanvasObject["kind"], ReadonlySet<string>> = {
  text: new Set(["content", "color", "size", "align"]),
  shape: new Set(["shape", "nodeType", "nodeMetadata", "label", "fill", "stroke"]),
  connector: new Set(["start", "end", "routing", "direction", "label", "color"]),
  image: new Set(["url", "assetId", "alt", "mimeType", "sourceUrl", "locked"]),
  draw: new Set(["points", "color", "size"]),
  path: new Set(["start", "segments", "closed", "fill", "stroke", "strokeWidth", "opacity", "lineCap", "lineJoin", "fillRule"]),
};

function isLifecycleNodeType(nodeType: DiagramNodeType | null): nodeType is "decision" | "open_question" {
  return nodeType === "decision" || nodeType === "open_question";
}

export function defaultNodeMetadata(nodeType: DiagramNodeType | null): NodeMetadata | null {
  if (nodeType === "decision") {
    return { kind: "decision", status: "proposed", owner: null, resolution: null, resolvedAt: null };
  }
  if (nodeType === "open_question") {
    return { kind: "open_question", status: "open", owner: null, resolution: null, resolvedAt: null };
  }
  return null;
}

function cleanOptionalText(value: string | null, field: "owner" | "resolution", maxLength: number): string | null {
  if (value === null) return null;
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maxLength) {
    throw new DomainError(
      "INVALID_OPERATION",
      `${field === "owner" ? "Node owner" : "Node resolution"} must be non-empty and no longer than ${maxLength} characters.`,
      { field, maxLength },
    );
  }
  return cleaned;
}

function authoritativeNodeMetadata(input: {
  nodeType: DiagramNodeType | null;
  requested: NodeMetadata | NodeMetadataInput | null | undefined;
  previous: NodeMetadata | null;
  now: number;
}): NodeMetadata | null {
  if (!isLifecycleNodeType(input.nodeType)) {
    if (input.requested !== undefined && input.requested !== null) {
      throw new DomainError("INVALID_OPERATION", "Only decision and open-question nodes can carry lifecycle metadata.", {
        nodeType: input.nodeType,
      });
    }
    return null;
  }

  const candidate = input.requested ?? (
    input.previous?.kind === input.nodeType ? input.previous : defaultNodeMetadata(input.nodeType)
  );
  if (!candidate || candidate.kind !== input.nodeType) {
    throw new DomainError("INVALID_OPERATION", "Node metadata kind must match the explicit node type.", {
      nodeType: input.nodeType,
      metadataKind: candidate?.kind ?? null,
    });
  }

  const owner = cleanOptionalText(candidate.owner, "owner", 160);
  const resolution = cleanOptionalText(candidate.resolution, "resolution", 10_000);
  const unresolved = candidate.kind === "decision"
    ? candidate.status === "proposed"
    : candidate.status === "open";
  if (unresolved && resolution !== null) {
    throw new DomainError("INVALID_OPERATION", "An unresolved decision or question cannot carry a resolution.", {
      nodeType: candidate.kind,
      status: candidate.status,
    });
  }
  if (!unresolved && resolution === null) {
    throw new DomainError("INVALID_OPERATION", "A resolved decision or non-open question requires a resolution or deferral note.", {
      nodeType: candidate.kind,
      status: candidate.status,
    });
  }

  const sameResolvedState = Boolean(
    !unresolved &&
    input.previous?.kind === candidate.kind &&
    input.previous.status === candidate.status &&
    input.previous.owner === owner &&
    input.previous.resolution === resolution &&
    input.previous.resolvedAt !== null,
  );
  return {
    ...candidate,
    owner,
    resolution,
    resolvedAt: unresolved ? null : sameResolvedState ? input.previous!.resolvedAt : input.now,
  } as NodeMetadata;
}

function validatePatchForObject(object: CanvasObject, patch: Record<string, unknown>): void {
  const invalidFields = Object.keys(patch).filter(
    (field) => !COMMON_PATCH_FIELDS.has(field) && !KIND_PATCH_FIELDS[object.kind].has(field),
  );
  if (invalidFields.length) {
    throw new DomainError(
      "INVALID_OPERATION",
      `A ${object.kind} object cannot be updated with ${invalidFields.join(", ")}.`,
      { objectId: object.id, kind: object.kind, invalidFields },
    );
  }
}

const EMPTY_BOUNDS: CanvasBounds = { x: 0, y: 0, width: 1, height: 1 };

export const BULK_CONNECTOR_ROUTING_THRESHOLD = CONNECTOR_ROUTING_QUALITY_BATCH_LIMIT;
export const BULK_CONNECTOR_MAX_CANDIDATES = CONNECTOR_ROUTING_BOUNDED_MAX_CANDIDATES;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function samePoint(left: { x: number; y: number }, right: { x: number; y: number }): boolean {
  return left.x === right.x && left.y === right.y;
}

function connectorGeometry(route: ResolvedConnectorRoute) {
  const bounds = connectorRouteBounds(route.points, 0);
  return {
    ...bounds,
    rotation: 0,
    start: route.start,
    end: route.end,
    routing: route.routing,
  };
}

function boundsFor(
  room: RoomState,
  objectIds: readonly string[],
  resolvedRoutes?: Record<string, ResolvedConnectorRoute>,
): CanvasBounds {
  const objects = unique(objectIds).flatMap((id) => room.objects[id] ?? []);
  if (!objects.length) return { ...EMPTY_BOUNDS };
  const bounds = objects.map((object) => {
    if (object.kind === "connector") {
      return resolvedRoutes?.[object.id]?.bounds ?? {
        x: object.x,
        y: object.y,
        width: object.width,
        height: object.height,
      };
    }
    if (object.kind === "path") return vectorPathBounds(object);
    return {
      x: object.x,
      y: object.y,
      width: object.width,
      height: object.height,
    };
  });
  const minX = Math.min(...bounds.map((bound) => bound.x));
  const minY = Math.min(...bounds.map((bound) => bound.y));
  const maxX = Math.max(...bounds.map((bound) => bound.x + bound.width));
  const maxY = Math.max(...bounds.map((bound) => bound.y + bound.height));
  return {
    x: minX,
    y: minY,
    width: Math.max(maxX - minX, 1),
    height: Math.max(maxY - minY, 1),
  };
}

function diagramComparable(diagram: Diagram) {
  return {
    title: diagram.title,
    description: diagram.description,
    diagramType: diagram.diagramType,
    category: diagram.category,
    tags: diagram.tags,
    memberObjectIds: diagram.memberObjectIds,
    connectorIds: diagram.connectorIds,
    bounds: diagram.bounds,
  };
}

function connectorGeometryChanged(
  connector: Extract<CanvasObject, { kind: "connector" }>,
  geometry: ReturnType<typeof connectorGeometry>,
): boolean {
  return (
    connector.x !== geometry.x ||
    connector.y !== geometry.y ||
    connector.width !== geometry.width ||
    connector.height !== geometry.height ||
    connector.rotation !== geometry.rotation ||
    connector.start.objectId !== geometry.start.objectId ||
    connector.end.objectId !== geometry.end.objectId ||
    !samePoint(connector.start, geometry.start) ||
    !samePoint(connector.end, geometry.end) ||
    JSON.stringify(connector.start) !== JSON.stringify(geometry.start) ||
    JSON.stringify(connector.end) !== JSON.stringify(geometry.end) ||
    JSON.stringify(normalizeConnectorRouting(connector.routing)) !== JSON.stringify(geometry.routing)
  );
}

/**
 * Migrates old persisted rooms into the current authoritative semantic model.
 * The caller must pass a private room copy because this function mutates it.
 */
export function normalizeRoomSemanticState(room: RoomState): RoomState {
  room.stateRevision = Math.max(room.stateRevision ?? room.roomRevision, room.roomRevision);
  room.diagrams ??= {};
  room.agentEditPolicy = room.agentEditPolicy === "review" ? "review" : "live";
  room.reviewProposals = Array.isArray(room.reviewProposals)
    ? room.reviewProposals
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
        .slice(0, MAX_ROOM_REVIEW_PROPOSALS)
    : [];
  for (const object of Object.values(room.objects)) {
    object.diagramIds = [];
    if (object.kind === "shape") {
      if (object.nodeType === undefined) object.nodeType = null;
      const persisted = (object as typeof object & { nodeMetadata?: NodeMetadata | null }).nodeMetadata;
      if (!isLifecycleNodeType(object.nodeType)) {
        object.nodeMetadata = null;
      } else if (persisted?.kind === object.nodeType) {
        try {
          object.nodeMetadata = authoritativeNodeMetadata({
            nodeType: object.nodeType,
            requested: persisted,
            previous: persisted,
            now: object.updatedAt,
          });
        } catch {
          object.nodeMetadata = defaultNodeMetadata(object.nodeType);
        }
      } else {
        object.nodeMetadata = defaultNodeMetadata(object.nodeType);
      }
    } else if (object.kind === "connector") {
      object.routing = normalizeConnectorRouting(object.routing);
    }
  }

  // Reads only materialize the canonical persisted route. Obstacle-aware
  // resolution belongs to a revision-checked mutation; doing it here made
  // polling both quadratic and capable of silently rewriting route geometry.
  const materializedRoutes = materializeConnectorRoutes(room);

  for (const diagram of Object.values(room.diagrams)) {
    diagram.tags = unique(diagram.tags ?? []);
    diagram.memberObjectIds = unique(diagram.memberObjectIds ?? []).filter(
      (id) => room.objects[id] && room.objects[id].kind !== "connector",
    );
    diagram.connectorIds = unique(diagram.connectorIds ?? []).filter(
      (id) => room.objects[id]?.kind === "connector",
    );
    diagram.bounds = boundsFor(room, [...diagram.memberObjectIds, ...diagram.connectorIds], materializedRoutes);
    for (const objectId of [...diagram.memberObjectIds, ...diagram.connectorIds]) {
      const object = room.objects[objectId];
      if (object) object.diagramIds.push(diagram.id);
    }
  }
  for (const object of Object.values(room.objects)) object.diagramIds.sort();
  return room;
}

function validateConnectorReferences(room: RoomState, object: CanvasObject): void {
  if (object.kind !== "connector") return;
  for (const [terminal, endpoint] of [["start", object.start], ["end", object.end]] as const) {
    if (!endpoint.objectId) continue;
    const target = room.objects[endpoint.objectId];
    if (!target) {
      throw new DomainError("OBJECT_NOT_FOUND", `Connector ${terminal} object ${endpoint.objectId} does not exist.`, {
        objectId: endpoint.objectId,
        connectorId: object.id,
        terminal,
      });
    }
    if (target.kind === "connector") {
      throw new DomainError("INVALID_OPERATION", "A connector endpoint must reference a non-connector canvas object.", {
        objectId: endpoint.objectId,
        connectorId: object.id,
        terminal,
      });
    }
  }
}

function validateDiagramMembers(room: RoomState, diagram: Pick<Diagram, "id" | "memberObjectIds" | "connectorIds">): void {
  const memberIds = unique(diagram.memberObjectIds);
  const connectorIds = unique(diagram.connectorIds);
  if (memberIds.length !== diagram.memberObjectIds.length || connectorIds.length !== diagram.connectorIds.length) {
    throw new DomainError("INVALID_OPERATION", "Diagram membership IDs must be unique.", { diagramId: diagram.id });
  }
  const overlap = memberIds.find((id) => connectorIds.includes(id));
  if (overlap) {
    throw new DomainError("INVALID_OPERATION", "An object cannot be both a diagram member and connector.", {
      diagramId: diagram.id,
      objectId: overlap,
    });
  }
  for (const objectId of memberIds) {
    const object = room.objects[objectId];
    if (!object) {
      throw new DomainError("OBJECT_NOT_FOUND", `Diagram member ${objectId} does not exist.`, {
        diagramId: diagram.id,
        objectId,
      });
    }
    if (object.kind === "connector") {
      throw new DomainError("INVALID_OPERATION", "Connectors belong in connectorIds, not memberObjectIds.", {
        diagramId: diagram.id,
        objectId,
      });
    }
  }
  for (const connectorId of connectorIds) {
    const object = room.objects[connectorId];
    if (!object) {
      throw new DomainError("OBJECT_NOT_FOUND", `Diagram connector ${connectorId} does not exist.`, {
        diagramId: diagram.id,
        objectId: connectorId,
      });
    }
    if (object.kind !== "connector") {
      throw new DomainError("INVALID_OPERATION", "connectorIds may contain only connector objects.", {
        diagramId: diagram.id,
        objectId: connectorId,
      });
    }
  }
}

function assertUniqueTouch(touched: Set<string>, objectId: string): void {
  if (touched.has(objectId)) {
    throw new DomainError(
      "INVALID_OPERATION",
      `Canvas object ${objectId} is targeted more than once in one semantic transaction. Combine its changes into one operation.`,
      { objectId },
    );
  }
  touched.add(objectId);
}

function applyObjectCommandMutable(
  room: RoomState,
  command: CanvasCommand,
  actor: ActorRef,
  now: number,
  touched: Set<string>,
): void {
  switch (command.type) {
    case "create": {
      if (room.objects[command.object.id] || room.diagrams[command.object.id]) {
        throw new DomainError(
          "INVALID_OPERATION",
          `Semantic ID ${command.object.id} already belongs to an object or Diagram in this room.`,
          { id: command.object.id },
        );
      }
      assertUniqueTouch(touched, command.object.id);
      const object = {
        ...command.object,
        diagramIds: [],
        ...(command.object.kind === "shape"
          ? {
              nodeType: command.object.nodeType ?? null,
              nodeMetadata: authoritativeNodeMetadata({
                nodeType: command.object.nodeType ?? null,
                requested: command.object.nodeMetadata,
                previous: null,
                now,
              }),
            }
          : {}),
        ...(command.object.kind === "connector"
          ? { routing: normalizeConnectorRouting(command.object.routing) }
          : {}),
        revision: 1,
        createdAt: now,
        updatedAt: now,
        createdBy: actor,
        lastEditedBy: actor,
      } as CanvasObject;
      validateConnectorReferences(room, object);
      validateImageReference(room, object);
      room.objects[object.id] = object;
      break;
    }
    case "update": {
      assertUniqueTouch(touched, command.objectId);
      const object = getObject(room, command.objectId);
      verifyLease(room, object, actor, command.leaseId, now);
      verifyRevision(object, command.expectedRevision);
      validatePatchForObject(object, command.patch as Record<string, unknown>);
      let patch = command.patch as Record<string, unknown>;
      if (object.kind === "shape" && ("nodeType" in patch || "nodeMetadata" in patch)) {
        const nextNodeType = "nodeType" in patch
          ? (patch.nodeType as DiagramNodeType | null)
          : object.nodeType;
        const requested = "nodeMetadata" in patch
          ? (patch.nodeMetadata as NodeMetadataInput | null)
          : nextNodeType === object.nodeType
            ? object.nodeMetadata ?? null
            : undefined;
        patch = {
          ...patch,
          nodeType: nextNodeType,
          nodeMetadata: authoritativeNodeMetadata({
            nodeType: nextNodeType,
            requested,
            previous: object.nodeMetadata ?? null,
            now,
          }),
        };
      }
      if (object.kind === "connector" && "routing" in patch) {
        patch = {
          ...patch,
          routing: normalizeConnectorRouting(
            patch.routing as Parameters<typeof normalizeConnectorRouting>[0],
          ),
        };
      }
      if (object.kind === "connector") {
        for (const terminal of ["start", "end"] as const) {
          if (!(terminal in patch)) continue;
          const endpoint = patch[terminal] as { x: number; y: number; objectId?: string | null };
          patch = { ...patch, [terminal]: { objectId: null, ...endpoint } };
        }
      }
      if (object.kind === "path" && "start" in patch) {
        const start = patch.start as { x: number; y: number };
        patch = { ...patch, start: { x: start.x, y: start.y } };
      }
      const updated = updateObject(object, patch, actor, now);
      validateConnectorReferences(room, updated);
      validateImageReference(room, updated);
      room.objects[object.id] = updated;
      break;
    }
    case "delete": {
      for (const target of command.targets) {
        assertUniqueTouch(touched, target.objectId);
        const object = getObject(room, target.objectId);
        verifyLease(room, object, actor, target.leaseId, now);
        verifyRevision(object, target.expectedRevision);
      }
      for (const target of command.targets) {
        delete room.objects[target.objectId];
        delete room.leases[target.objectId];
      }
      break;
    }
    case "move": {
      for (const target of command.targets) {
        assertUniqueTouch(touched, target.objectId);
        const object = getObject(room, target.objectId);
        verifyLease(room, object, actor, target.leaseId, now);
        verifyRevision(object, target.expectedRevision);
      }
      for (const target of command.targets) {
        const object = room.objects[target.objectId];
        room.objects[target.objectId] = updateObject(object, { x: target.x, y: target.y }, actor, now);
      }
      break;
    }
    case "group": {
      for (const target of command.targets) {
        assertUniqueTouch(touched, target.objectId);
        const object = getObject(room, target.objectId);
        verifyLease(room, object, actor, target.leaseId, now);
        verifyRevision(object, target.expectedRevision);
      }
      for (const target of command.targets) {
        const object = room.objects[target.objectId];
        room.objects[target.objectId] = updateObject(object, { groupId: command.groupId }, actor, now);
      }
      break;
    }
  }
}

function applyDiagramCommandMutable(
  room: RoomState,
  command: DiagramCommand,
  actor: ActorRef,
  now: number,
  touched: Set<string>,
): void {
  const diagrams = room.diagrams ?? (room.diagrams = {});
  if (command.type === "diagram.create") {
    if (diagrams[command.diagram.id] || room.objects[command.diagram.id]) {
      throw new DomainError(
        "INVALID_OPERATION",
        `Semantic ID ${command.diagram.id} already belongs to an object or Diagram in this room.`,
        { id: command.diagram.id },
      );
    }
    if (touched.has(command.diagram.id)) {
      throw new DomainError("INVALID_OPERATION", `Diagram ${command.diagram.id} is targeted more than once.`, {
        diagramId: command.diagram.id,
      });
    }
    touched.add(command.diagram.id);
    validateDiagramMembers(room, command.diagram);
    diagrams[command.diagram.id] = {
      ...command.diagram,
      tags: unique(command.diagram.tags),
      memberObjectIds: [...command.diagram.memberObjectIds],
      connectorIds: [...command.diagram.connectorIds],
      bounds: boundsFor(room, [...command.diagram.memberObjectIds, ...command.diagram.connectorIds]),
      revision: 1,
      createdAt: now,
      updatedAt: now,
      createdBy: actor,
      lastEditedBy: actor,
    };
    return;
  }

  const diagram = diagrams[command.diagramId];
  if (!diagram) {
    throw new DomainError("DIAGRAM_NOT_FOUND", `Diagram ${command.diagramId} does not exist.`, {
      diagramId: command.diagramId,
    });
  }
  if (touched.has(command.diagramId)) {
    throw new DomainError("INVALID_OPERATION", `Diagram ${command.diagramId} is targeted more than once.`, {
      diagramId: command.diagramId,
    });
  }
  touched.add(command.diagramId);
  if (diagram.revision !== command.expectedRevision) {
    throw new DomainError(
      "REVISION_CONFLICT",
      `Diagram ${diagram.id} changed from revision ${command.expectedRevision} to ${diagram.revision}.`,
      { diagramId: diagram.id, expectedRevision: command.expectedRevision, currentRevision: diagram.revision },
    );
  }
  const updated = { ...diagram, ...command.patch };
  validateDiagramMembers(room, updated);
  diagrams[diagram.id] = {
    ...updated,
    id: diagram.id,
    createdAt: diagram.createdAt,
    createdBy: diagram.createdBy,
    revision: diagram.revision,
    updatedAt: now,
    lastEditedBy: actor,
  };
}

export type SemanticMutationResult = {
  room: RoomState;
  changedObjectIds: string[];
  changedDiagramIds: string[];
  membershipObjectIds: string[];
  positions?: Array<{ objectId: string; x: number; y: number }>;
};

export function applySemanticTransaction(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  transaction: SemanticTransaction,
  now = Date.now(),
  actorOverride?: ActorRef,
  publishBrowserAgentPresence = true,
): SemanticMutationResult {
  if (transaction.commands.length + transaction.diagramCommands.length + (transaction.autoLayout ? 1 : 0) === 0) {
    throw new DomainError("INVALID_OPERATION", "A semantic transaction requires at least one operation.");
  }
  const room = normalizeRoomSemanticState(structuredClone(source));
  const baseline = structuredClone(room);
  const participant = requireParticipant(room, participantId);
  requireMutationRole(participant, actorKind);
  const actor = mutationActor(participant, actorKind, actorOverride);
  pruneExpiredLeases(room, now);
  const touchedObjectIds = new Set<string>();
  const touchedDiagramIds = new Set<string>();
  const movedObjectIds = new Set(
    transaction.commands.flatMap((command) =>
      command.type === "move" ? command.targets.map((target) => target.objectId) : []
    ),
  );

  for (const command of transaction.commands) {
    applyObjectCommandMutable(room, command, actor, now, touchedObjectIds);
  }
  for (const command of transaction.diagramCommands) {
    applyDiagramCommandMutable(room, command, actor, now, touchedDiagramIds);
  }
  const positions = transaction.autoLayout
    ? applyLayoutMutable(room, baseline, transaction.autoLayout, actor, now, touchedObjectIds)
    : undefined;

  // Authored elbow vertices are absolute page-space points. When a move
  // translates both bound endpoint objects by the same delta, translate those
  // vertices before authoritative route materialization. A connector explicitly
  // updated in the transaction already carries the caller's intended routing.
  for (const baselineObject of Object.values(baseline.objects)) {
    if (
      baselineObject.kind !== "connector"
      || touchedObjectIds.has(baselineObject.id)
      || !normalizeConnectorRouting(baselineObject.routing).waypoints
    ) {
      continue;
    }
    const delta = commonBoundConnectorTranslation(
      baselineObject,
      baseline.objects,
      room.objects,
      movedObjectIds,
    );
    if (!delta) continue;
    const current = room.objects[baselineObject.id];
    if (current?.kind !== "connector") continue;
    current.routing = translateAuthoredConnectorRouting(current.routing, delta);
  }

  // Bound connector geometry is authoritative server state. Implicit changes
  // honor active-object leases and receive the same actor attribution.
  const connectorIdsToResolve = computeAffectedConnectorIds({
    baseline,
    current: room,
    touchedObjectIds,
    touchedDiagramIds,
  });
  const resolvedRoutes = connectorIdsToResolve.size
    ? resolveAffectedConnectorRoutes(
        room,
        connectorIdsToResolve,
        connectorIdsToResolve.size > BULK_CONNECTOR_ROUTING_THRESHOLD
          ? { resolutionMode: "bounded", maxCandidates: BULK_CONNECTOR_MAX_CANDIDATES }
          : undefined,
      )
    // Diagram bounds below still need the persisted paths and label bounds.
    : materializeConnectorRoutes(room);
  if (connectorIdsToResolve.size) {
    for (const object of Object.values(room.objects)) {
      if (object.kind !== "connector") continue;
      if (!connectorIdsToResolve.has(object.id)) continue;
      const route = resolvedRoutes[object.id];
      if (!route) continue;
      const geometry = connectorGeometry(route);
      if (!connectorGeometryChanged(object, geometry)) continue;
      const wasExplicitlyTouched = touchedObjectIds.has(object.id);
      if (!wasExplicitlyTouched && baseline.objects[object.id]) verifyLease(room, object, actor, undefined, now);
      Object.assign(object, geometry);
      if (!wasExplicitlyTouched && baseline.objects[object.id]) {
        object.revision += 1;
        object.updatedAt = now;
        object.lastEditedBy = actor;
      }
      touchedObjectIds.add(object.id);
    }
  }

  const diagrams = room.diagrams ?? (room.diagrams = {});
  const baselineDiagrams = baseline.diagrams ?? {};
  const memberTouchedDiagramIds = new Set<string>();
  for (const objectId of touchedObjectIds) {
    for (const diagramId of baseline.objects[objectId]?.diagramIds ?? []) {
      memberTouchedDiagramIds.add(diagramId);
    }
    for (const diagram of Object.values(baselineDiagrams)) {
      if (diagram.memberObjectIds.includes(objectId) || diagram.connectorIds.includes(objectId)) {
        memberTouchedDiagramIds.add(diagram.id);
      }
    }
    for (const diagram of Object.values(diagrams)) {
      if (diagram.memberObjectIds.includes(objectId) || diagram.connectorIds.includes(objectId)) {
        memberTouchedDiagramIds.add(diagram.id);
      }
    }
  }
  for (const diagram of Object.values(diagrams)) {
    const wasExplicitlyTouched = touchedDiagramIds.has(diagram.id);
    if (!wasExplicitlyTouched) {
      diagram.memberObjectIds = unique(diagram.memberObjectIds).filter(
        (id) => room.objects[id] && room.objects[id].kind !== "connector",
      );
      diagram.connectorIds = unique(diagram.connectorIds).filter(
        (id) => room.objects[id]?.kind === "connector",
      );
    }
    diagram.tags = unique(diagram.tags);
    diagram.bounds = boundsFor(room, [...diagram.memberObjectIds, ...diagram.connectorIds], resolvedRoutes);
    const before = baselineDiagrams[diagram.id];
    if (!before) {
      touchedDiagramIds.add(diagram.id);
    } else if (
      wasExplicitlyTouched ||
      memberTouchedDiagramIds.has(diagram.id) ||
      JSON.stringify(diagramComparable(before)) !== JSON.stringify(diagramComparable(diagram))
    ) {
      diagram.revision = before.revision + 1;
      diagram.updatedAt = now;
      diagram.lastEditedBy = actor;
      touchedDiagramIds.add(diagram.id);
    }
  }

  // Diagram records are the source of truth; object.diagramIds is a
  // normalized reverse index for efficient semantic query and neighborhood reads.
  for (const object of Object.values(room.objects)) object.diagramIds = [];
  for (const diagram of Object.values(diagrams)) {
    for (const objectId of [...diagram.memberObjectIds, ...diagram.connectorIds]) {
      const object = room.objects[objectId];
      if (object) object.diagramIds.push(diagram.id);
    }
  }
  for (const object of Object.values(room.objects)) object.diagramIds.sort();
  const membershipObjectIds = Object.values(room.objects)
    .filter((object) => {
      const previous = baseline.objects[object.id]?.diagramIds ?? [];
      return JSON.stringify(previous) !== JSON.stringify(object.diagramIds);
    })
    .map((object) => object.id);

  if (actorKind === "agent" && publishBrowserAgentPresence) {
    room.participants[participantId].agentActive = true;
    room.participants[participantId].agent.lastSeenAt = now;
  }
  touchRoom(room, now);
  return {
    room,
    changedObjectIds: [...touchedObjectIds],
    changedDiagramIds: [...touchedDiagramIds],
    membershipObjectIds,
    ...(positions ? { positions } : {}),
  };
}

export function applyCanvasCommand(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  command: CanvasCommand,
  now = Date.now(),
  actorOverride?: ActorRef,
): { room: RoomState; changedObjectIds: string[] } {
  const result = applySemanticTransaction(
    source,
    participantId,
    actorKind,
    { commands: [command], diagramCommands: [] },
    now,
    actorOverride,
  );
  return { room: result.room, changedObjectIds: result.changedObjectIds };
}

function rejectUnsafeRevert(message: string, details?: Record<string, unknown>): never {
  throw new DomainError("REVISION_CONFLICT", message, details);
}

function mapUniqueExpectations<T extends { state: "present" | "absent" }>(
  expectations: readonly T[],
  idFor: (expectation: T) => string,
  entityType: "object" | "Diagram",
): Map<string, T> {
  const result = new Map<string, T>();
  for (const expectation of expectations) {
    const id = idFor(expectation);
    if (result.has(id)) {
      throw new DomainError("INVALID_OPERATION", `${entityType} revert expectations must be unique.`, { id });
    }
    result.set(id, expectation);
  }
  return result;
}

function assertExactExpectationIds(
  expectedIds: readonly string[],
  actualIds: Iterable<string>,
  entityType: "object" | "Diagram",
): void {
  const expected = new Set(expectedIds);
  const actual = new Set(actualIds);
  const missingIds = [...expected].filter((id) => !actual.has(id));
  const extraIds = [...actual].filter((id) => !expected.has(id));
  if (missingIds.length || extraIds.length) {
    rejectUnsafeRevert(`Reverting this activity requires exact ${entityType} post-state guards.`, {
      entityType,
      missingIds,
      extraIds,
    });
  }
}

function expectationMatchesGuard(
  expectation: RevertObjectExpectation | RevertDiagramExpectation,
  guard: { state: "present"; revision: number } | { state: "absent" },
): boolean {
  return expectation.state === guard.state &&
    (expectation.state === "absent" || (guard.state === "present" && expectation.expectedRevision === guard.revision));
}

function geometryChanged(before: CanvasObject | null, after: CanvasObject | null): boolean {
  if (!before || !after) return true;
  return before.x !== after.x || before.y !== after.y || before.width !== after.width ||
    before.height !== after.height || before.rotation !== after.rotation;
}

function validateRevertDependencies(room: RoomState, activity: RoomActivity): void {
  const guardedObjectIds = new Set(Object.keys(activity.objectGuards));
  const guardedDiagramIds = new Set(Object.keys(activity.diagramGuards));
  const dependencySensitiveIds = new Set(
    activity.objectChanges
      .filter((change) => change.mode === "direct" && geometryChanged(change.before, change.after))
      .map((change) => change.objectId),
  );
  if (!dependencySensitiveIds.size) return;

  const externalConnectorIds = Object.values(room.objects)
    .filter((object) => object.kind === "connector")
    .filter(
      (connector) =>
        (connector.start.objectId !== null && dependencySensitiveIds.has(connector.start.objectId)) ||
        (connector.end.objectId !== null && dependencySensitiveIds.has(connector.end.objectId)),
    )
    .map((connector) => connector.id)
    .filter((connectorId) => !guardedObjectIds.has(connectorId));

  const externalDiagramIds = Object.values(room.diagrams ?? {})
    .filter((diagram) =>
      [...diagram.memberObjectIds, ...diagram.connectorIds].some((objectId) => dependencySensitiveIds.has(objectId)),
    )
    .map((diagram) => diagram.id)
    .filter((diagramId) => !guardedDiagramIds.has(diagramId));

  if (externalConnectorIds.length || externalDiagramIds.length) {
    rejectUnsafeRevert(
      "The activity cannot be reverted because later relationships depend on an affected object.",
      {
        activityId: activity.id,
        objectIds: [...dependencySensitiveIds],
        externalConnectorIds,
        externalDiagramIds,
      },
    );
  }
}

/**
 * Applies a compensating mutation for a recorded activity. This never rewinds
 * room history: every restored entity receives a new revision and attribution.
 */
export function applyActivityRevert(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  activity: RoomActivity,
  request: RevertActivityRequest,
  now = Date.now(),
  actorOverride?: ActorRef,
): SemanticMutationResult {
  if (activity.roomId !== source.id || request.activityId !== activity.id) {
    throw new DomainError("INVALID_OPERATION", "The requested activity does not belong to this room.", {
      activityId: request.activityId,
    });
  }
  const room = normalizeRoomSemanticState(structuredClone(source));
  const baseline = structuredClone(room);
  const participant = requireParticipant(room, participantId);
  requireMutationRole(participant, actorKind);
  const actor = mutationActor(participant, actorKind, actorOverride);
  pruneExpiredLeases(room, now);

  const objectExpectations = mapUniqueExpectations(
    request.objectExpectations,
    (expectation) => expectation.objectId,
    "object",
  );
  const diagramExpectations = mapUniqueExpectations(
    request.diagramExpectations,
    (expectation) => expectation.diagramId,
    "Diagram",
  );
  assertExactExpectationIds(Object.keys(activity.objectGuards), objectExpectations.keys(), "object");
  assertExactExpectationIds(Object.keys(activity.diagramGuards), diagramExpectations.keys(), "Diagram");

  const recordedObjects = new Map(activity.objectChanges.map((change) => [change.objectId, change.after]));
  const recordedDiagrams = new Map(activity.diagramChanges.map((change) => [change.diagramId, change.after]));

  for (const [objectId, guard] of Object.entries(activity.objectGuards)) {
    const expectation = objectExpectations.get(objectId)!;
    if (!expectationMatchesGuard(expectation, guard)) {
      rejectUnsafeRevert(`The supplied post-state guard for object ${objectId} does not match the activity.`, {
        activityId: activity.id,
        objectId,
        required: guard,
      });
    }
    const current = room.objects[objectId];
    if (guard.state === "absent") {
      if (current) {
        rejectUnsafeRevert(`Canvas object ${objectId} was recreated after this activity.`, {
          activityId: activity.id,
          objectId,
          required: guard,
          current: { state: "present", revision: current.revision },
        });
      }
      continue;
    }
    if (!current || current.revision !== guard.revision) {
      rejectUnsafeRevert(`Canvas object ${objectId} changed after this activity.`, {
        activityId: activity.id,
        objectId,
        required: guard,
        current: current ? { state: "present", revision: current.revision } : { state: "absent" },
      });
    }
    const recorded = recordedObjects.get(objectId);
    // IDs and revisions can be reused after deletion. Compare the immutable
    // post-state too, including creation identity. Reverse Diagram membership
    // is derived independently and is validated through its own guards.
    if (!recorded || !isDeepStrictEqual({ ...current, diagramIds: [] }, { ...recorded, diagramIds: [] })) {
      rejectUnsafeRevert(`Canvas object ${objectId} was recreated or changed after this activity.`, {
        activityId: activity.id,
        objectId,
        required: guard,
        current: { state: "present", revision: current.revision },
      });
    }
    verifyLease(
      room,
      current,
      actor,
      expectation.state === "present" ? expectation.leaseId : undefined,
      now,
    );
  }

  for (const [diagramId, guard] of Object.entries(activity.diagramGuards)) {
    const expectation = diagramExpectations.get(diagramId)!;
    if (!expectationMatchesGuard(expectation, guard)) {
      rejectUnsafeRevert(`The supplied post-state guard for Diagram ${diagramId} does not match the activity.`, {
        activityId: activity.id,
        diagramId,
        required: guard,
      });
    }
    const current = room.diagrams?.[diagramId];
    if (guard.state === "absent") {
      if (current) {
        rejectUnsafeRevert(`Diagram ${diagramId} was recreated after this activity.`, {
          activityId: activity.id,
          diagramId,
          required: guard,
          current: { state: "present", revision: current.revision },
        });
      }
    } else if (!current || current.revision !== guard.revision) {
      rejectUnsafeRevert(`Diagram ${diagramId} changed after this activity.`, {
        activityId: activity.id,
        diagramId,
        required: guard,
        current: current ? { state: "present", revision: current.revision } : { state: "absent" },
      });
    } else {
      const recorded = recordedDiagrams.get(diagramId);
      // Bounds are derived from member geometry; the retained post-state
      // fences the Diagram's authored metadata and creation identity.
      if (!recorded || !isDeepStrictEqual({ ...current, bounds: null }, { ...recorded, bounds: null })) {
        rejectUnsafeRevert(`Diagram ${diagramId} was recreated or changed after this activity.`, {
          activityId: activity.id,
          diagramId,
          required: guard,
          current: { state: "present", revision: current.revision },
        });
      }
    }
  }

  validateRevertDependencies(room, activity);

  for (const change of activity.objectChanges) {
    if (change.mode === "derived_membership") continue;
    const current = room.objects[change.objectId];
    if (!change.before) {
      delete room.objects[change.objectId];
      delete room.leases[change.objectId];
      continue;
    }
    room.objects[change.objectId] = {
      ...structuredClone(change.before),
      diagramIds: [],
      revision: (current?.revision ?? change.before.revision) + 1,
      createdAt: change.before.createdAt,
      createdBy: structuredClone(change.before.createdBy),
      updatedAt: now,
      lastEditedBy: actor,
    } as CanvasObject;
  }

  room.diagrams ??= {};
  for (const change of activity.diagramChanges) {
    const current = room.diagrams[change.diagramId];
    if (!change.before) {
      delete room.diagrams[change.diagramId];
      continue;
    }
    room.diagrams[change.diagramId] = {
      ...structuredClone(change.before),
      revision: (current?.revision ?? change.before.revision) + 1,
      createdAt: change.before.createdAt,
      createdBy: structuredClone(change.before.createdBy),
      updatedAt: now,
      lastEditedBy: actor,
    };
  }

  for (const object of Object.values(room.objects)) validateConnectorReferences(room, object);
  for (const diagram of Object.values(room.diagrams)) validateDiagramMembers(room, diagram);
  normalizeRoomSemanticState(room);

  const membershipObjectIds = Object.values(room.objects)
    .filter((object) =>
      JSON.stringify(baseline.objects[object.id]?.diagramIds ?? []) !== JSON.stringify(object.diagramIds),
    )
    .map((object) => object.id);
  const changedObjectIds = unique(
    activity.objectChanges.filter((change) => change.mode === "direct").map((change) => change.objectId),
  );
  const changedDiagramIds = activity.diagramChanges.map((change) => change.diagramId);
  if (actorKind === "agent") {
    room.participants[participantId].agentActive = true;
    room.participants[participantId].agent.lastSeenAt = now;
  }
  touchRoom(room, now);
  return { room, changedObjectIds, changedDiagramIds, membershipObjectIds };
}

type LayoutConnector = Extract<CanvasObject, { kind: "connector" }>;

type HierarchyGraph = {
  components: string[][];
  incoming: ReadonlyMap<string, readonly string[]>;
  outgoing: ReadonlyMap<string, readonly string[]>;
  levelById: ReadonlyMap<string, number>;
};

function hierarchyGraph(
  orderedIds: readonly string[],
  connectors: readonly LayoutConnector[],
): HierarchyGraph {
  const order = new Map(orderedIds.map((id, index) => [id, index]));
  const outgoing = new Map(orderedIds.map((id) => [id, new Set<string>()]));
  const incoming = new Map(orderedIds.map((id) => [id, new Set<string>()]));
  const adjacent = new Map(orderedIds.map((id) => [id, new Set<string>()]));
  const indegree = new Map(orderedIds.map((id) => [id, 0]));

  for (const connector of connectors) {
    if (connector.direction === "none") continue;
    const start = connector.start.objectId;
    const end = connector.end.objectId;
    if (!start || !end || start === end || !order.has(start) || !order.has(end)) continue;
    const neighbors = outgoing.get(start)!;
    if (neighbors.has(end)) continue;
    neighbors.add(end);
    incoming.get(end)!.add(start);
    adjacent.get(start)!.add(end);
    adjacent.get(end)!.add(start);
    indegree.set(end, (indegree.get(end) ?? 0) + 1);
  }

  const ready = orderedIds.filter((id) => indegree.get(id) === 0);
  const levelById = new Map(orderedIds.map((id) => [id, 0]));
  const visited: string[] = [];
  while (ready.length) {
    ready.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
    const current = ready.shift()!;
    visited.push(current);
    for (const next of outgoing.get(current) ?? []) {
      levelById.set(next, Math.max(levelById.get(next) ?? 0, (levelById.get(current) ?? 0) + 1));
      const nextIndegree = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, nextIndegree);
      if (nextIndegree === 0) ready.push(next);
    }
  }
  if (visited.length !== orderedIds.length) {
    const visitedIds = new Set(visited);
    const cyclicObjectIds = orderedIds.filter((id) => !visitedIds.has(id));
    throw new DomainError(
      "INVALID_OPERATION",
      "Hierarchy layout requires an acyclic set of directed semantic connectors.",
      { cyclicObjectIds },
    );
  }

  const components: string[][] = [];
  const assigned = new Set<string>();
  for (const root of orderedIds) {
    if (assigned.has(root)) continue;
    const component: string[] = [];
    const pending = [root];
    assigned.add(root);
    while (pending.length) {
      const current = pending.shift()!;
      component.push(current);
      const neighbors = [...(adjacent.get(current) ?? [])].sort(
        (left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0),
      );
      for (const neighbor of neighbors) {
        if (assigned.has(neighbor)) continue;
        assigned.add(neighbor);
        pending.push(neighbor);
      }
    }
    component.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
    components.push(component);
  }

  const orderedNeighbors = (neighbors: ReadonlyMap<string, ReadonlySet<string>>) =>
    new Map(
      orderedIds.map((id) => [
        id,
        [...(neighbors.get(id) ?? [])].sort(
          (left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0),
        ),
      ]),
    );
  return {
    components,
    incoming: orderedNeighbors(incoming),
    outgoing: orderedNeighbors(outgoing),
    levelById,
  };
}

function hierarchyCrossings(
  levels: readonly (readonly string[])[],
  incoming: ReadonlyMap<string, readonly string[]>,
  levelById: ReadonlyMap<string, number>,
): number {
  const positionById = new Map(
    levels.flatMap((level) => level.map((id, position) => [
      id,
      (position + 0.5) / Math.max(level.length, 1),
    ] as const)),
  );
  const segmentsByBoundary = new Map<number, Array<{ left: number; right: number }>>();
  for (const level of levels) {
    for (const end of level) {
      for (const start of incoming.get(end) ?? []) {
        const startRank = levelById.get(start);
        const endRank = levelById.get(end);
        const startPosition = positionById.get(start);
        const endPosition = positionById.get(end);
        if (
          startRank === undefined ||
          endRank === undefined ||
          startPosition === undefined ||
          endPosition === undefined ||
          startRank >= endRank
        ) {
          continue;
        }
        const span = endRank - startRank;
        for (let boundary = startRank; boundary < endRank; boundary += 1) {
          const leftProgress = (boundary - startRank) / span;
          const rightProgress = (boundary + 1 - startRank) / span;
          const segments = segmentsByBoundary.get(boundary) ?? [];
          segments.push({
            left: startPosition + (endPosition - startPosition) * leftProgress,
            right: startPosition + (endPosition - startPosition) * rightProgress,
          });
          segmentsByBoundary.set(boundary, segments);
        }
      }
    }
  }

  let crossings = 0;
  for (const segments of segmentsByBoundary.values()) {
    const orderedSegments = [...segments].sort(
      (left, right) => left.left - right.left || left.right - right.right,
    );
    const rightPositions = [...new Set(orderedSegments.map((segment) => segment.right))]
      .sort((left, right) => left - right);
    const rightIndex = new Map(rightPositions.map((position, index) => [position, index]));
    const fenwick = Array.from({ length: rightPositions.length + 1 }, () => 0);
    const seenAtOrBefore = (positionIndex: number) => {
      let count = 0;
      for (let index = positionIndex + 1; index > 0; index -= index & -index) count += fenwick[index];
      return count;
    };
    const remember = (positionIndex: number) => {
      for (let index = positionIndex + 1; index < fenwick.length; index += index & -index) {
        fenwick[index] += 1;
      }
    };
    let seen = 0;
    for (let groupStart = 0; groupStart < orderedSegments.length;) {
      const startPosition = orderedSegments[groupStart].left;
      let groupEnd = groupStart + 1;
      while (
        groupEnd < orderedSegments.length &&
        Math.abs(orderedSegments[groupEnd].left - startPosition) <= Number.EPSILON
      ) {
        groupEnd += 1;
      }
      for (let index = groupStart; index < groupEnd; index += 1) {
        const endPositionIndex = rightIndex.get(orderedSegments[index].right) ?? 0;
        crossings += seen - seenAtOrBefore(endPositionIndex);
      }
      for (let index = groupStart; index < groupEnd; index += 1) {
        remember(rightIndex.get(orderedSegments[index].right) ?? 0);
        seen += 1;
      }
      groupStart = groupEnd;
    }
  }
  return crossings;
}

function optimizedHierarchyLevels(
  component: readonly string[],
  graph: HierarchyGraph,
  originalOrder: ReadonlyMap<string, number>,
): string[][] {
  const maxLevel = Math.max(...component.map((id) => graph.levelById.get(id) ?? 0), 0);
  const levels = Array.from({ length: maxLevel + 1 }, (_, level) =>
    component.filter((id) => graph.levelById.get(id) === level),
  );
  let best = levels.map((level) => [...level]);
  let bestCrossings = hierarchyCrossings(best, graph.incoming, graph.levelById);

  const reorder = (
    levelIndex: number,
    neighbors: ReadonlyMap<string, readonly string[]>,
  ) => {
    const current = levels[levelIndex];
    const currentOrder = new Map(current.map((id, index) => [id, index]));
    const positionById = new Map(
      levels.flatMap((level) => level.map((id, position) => [id, position] as const)),
    );
    levels[levelIndex] = [...current].sort((left, right) => {
      const barycenter = (id: string) => {
        const positions = (neighbors.get(id) ?? [])
          .map((neighbor) => positionById.get(neighbor))
          .filter((position): position is number => position !== undefined);
        return positions.length
          ? positions.reduce((sum, position) => sum + position, 0) / positions.length
          : null;
      };
      const leftCenter = barycenter(left);
      const rightCenter = barycenter(right);
      if (leftCenter !== null && rightCenter !== null && leftCenter !== rightCenter) {
        return leftCenter - rightCenter;
      }
      if (leftCenter === null && rightCenter !== null) return 1;
      if (leftCenter !== null && rightCenter === null) return -1;
      return (
        (currentOrder.get(left) ?? 0) - (currentOrder.get(right) ?? 0) ||
        (originalOrder.get(left) ?? 0) - (originalOrder.get(right) ?? 0)
      );
    });
  };

  const rememberBest = () => {
    const crossings = hierarchyCrossings(levels, graph.incoming, graph.levelById);
    if (crossings < bestCrossings) {
      bestCrossings = crossings;
      best = levels.map((level) => [...level]);
    }
  };

  // Alternating barycentric sweeps are deterministic and substantially reduce
  // crossings. Caller order remains the stable tie-breaker, and retaining the
  // best sweep prevents oscillation.
  for (let pass = 0; pass < 4 && bestCrossings > 0; pass += 1) {
    for (let level = 1; level < levels.length; level += 1) {
      reorder(level, graph.incoming);
    }
    rememberBest();
    for (let level = levels.length - 2; level >= 0; level -= 1) {
      reorder(level, graph.outgoing);
    }
    rememberBest();
  }

  // Direct barycenters do not give an intermediate rank a neighbor for a
  // long edge that merely passes through it. Deterministic adjacent swaps,
  // scored against every crossed rank boundary above, close that gap without
  // introducing persisted virtual nodes or changing the layout schema.
  levels.splice(0, levels.length, ...best.map((level) => [...level]));
  let localCrossings = bestCrossings;
  for (let pass = 0; pass < 4 && localCrossings > 0; pass += 1) {
    let improved = false;
    const rankOrder = pass % 2 === 0
      ? levels.map((_, index) => index)
      : levels.map((_, index) => index).reverse();
    for (const rank of rankOrder) {
      const level = levels[rank];
      const pairOrder = pass % 2 === 0
        ? Array.from({ length: Math.max(level.length - 1, 0) }, (_, index) => index)
        : Array.from({ length: Math.max(level.length - 1, 0) }, (_, index) => level.length - 2 - index);
      for (const index of pairOrder) {
        [level[index], level[index + 1]] = [level[index + 1], level[index]];
        const candidateCrossings = hierarchyCrossings(levels, graph.incoming, graph.levelById);
        if (candidateCrossings < localCrossings) {
          localCrossings = candidateCrossings;
          improved = true;
          best = levels.map((candidateLevel) => [...candidateLevel]);
          bestCrossings = candidateCrossings;
        } else {
          [level[index], level[index + 1]] = [level[index + 1], level[index]];
        }
      }
    }
    if (!improved) break;
  }
  return best;
}

function layoutConnectors(room: RoomState, command: LayoutCommand, selected: Set<string>) {
  const diagramConnectorIds = command.diagramId
    ? new Set(room.diagrams?.[command.diagramId]?.connectorIds ?? [])
    : null;
  return Object.values(room.objects)
    .filter((object): object is Extract<CanvasObject, { kind: "connector" }> => {
      if (object.kind !== "connector" || !object.start.objectId || !object.end.objectId) return false;
      if (!selected.has(object.start.objectId) || !selected.has(object.end.objectId)) return false;
      return !diagramConnectorIds || diagramConnectorIds.has(object.id);
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

function labelAwareBoundaryGaps(input: {
  count: number;
  minimum: number;
  direction: "right" | "down";
  density: LayoutCommand["density"];
  rankById: ReadonlyMap<string, number>;
  connectors: ReturnType<typeof layoutConnectors>;
}): number[] {
  const gaps = Array.from({ length: Math.max(0, input.count - 1) }, () => input.minimum);
  for (const connector of input.connectors) {
    const startRank = input.rankById.get(connector.start.objectId!);
    const endRank = input.rankById.get(connector.end.objectId!);
    if (startRank === undefined || endRank === undefined || startRank === endRank) continue;
    const required = connectorLabelPrimaryClearance(connector.label, input.direction, input.density);
    if (!required) continue;
    const firstBoundary = Math.min(startRank, endRank);
    const lastBoundary = Math.max(startRank, endRank);
    for (let boundary = firstBoundary; boundary < lastBoundary; boundary += 1) {
      gaps[boundary] = Math.max(gaps[boundary] ?? input.minimum, required);
    }
  }
  return gaps;
}

function layoutPositions(room: RoomState, command: LayoutCommand): Map<string, { x: number; y: number }> {
  const objects = command.targets.map((target) => getObject(room, target.objectId));
  for (const object of objects) {
    if (object.kind === "connector") {
      throw new DomainError(
        "INVALID_OPERATION",
        "Layout targets must be nodes or canvas content; bound connectors are positioned automatically.",
        { objectId: object.id },
      );
    }
  }
  const origin = command.origin ?? {
    x: Math.min(...objects.map((object) => object.x)),
    y: Math.min(...objects.map((object) => object.y)),
  };
  const positions = new Map<string, { x: number; y: number }>();
  const selected = new Set(objects.map((object) => object.id));
  const connectors = layoutConnectors(room, command, selected);
  const gaps = minimumLayoutGaps(command);

  if (command.layout === "flow") {
    const rankById = new Map(objects.map((object, index) => [object.id, index]));
    const primaryGaps = labelAwareBoundaryGaps({
      count: objects.length,
      minimum: gaps.primaryGap,
      direction: command.direction,
      density: command.density,
      rankById,
      connectors,
    });
    let cursor = command.direction === "right" ? origin.x : origin.y;
    for (const [index, object] of objects.entries()) {
      positions.set(
        object.id,
        command.direction === "right" ? { x: cursor, y: origin.y } : { x: origin.x, y: cursor },
      );
      cursor +=
        (command.direction === "right" ? object.width : object.height) +
        (primaryGaps[index] ?? 0);
    }
    return positions;
  }

  if (command.layout === "grid") {
    const columns = Math.min(command.columns ?? Math.ceil(Math.sqrt(objects.length)), objects.length);
    const rows = Math.ceil(objects.length / columns);
    const slots = objects.map((object, index) => {
      if (command.direction === "right") return { object, row: Math.floor(index / columns), column: index % columns };
      return { object, row: index % rows, column: Math.floor(index / rows) };
    });
    const columnWidths = Array.from({ length: columns }, (_, column) =>
      Math.max(...slots.filter((slot) => slot.column === column).map((slot) => slot.object.width), 1),
    );
    const rowHeights = Array.from({ length: rows }, (_, row) =>
      Math.max(...slots.filter((slot) => slot.row === row).map((slot) => slot.object.height), 1),
    );
    const columnById = new Map(slots.map((slot) => [slot.object.id, slot.column]));
    const rowById = new Map(slots.map((slot) => [slot.object.id, slot.row]));
    const columnGaps = labelAwareBoundaryGaps({
      count: columns,
      minimum: gaps.primaryGap,
      direction: "right",
      density: command.density,
      rankById: columnById,
      connectors,
    });
    const rowGaps = labelAwareBoundaryGaps({
      count: rows,
      minimum: gaps.secondaryGap,
      direction: "down",
      density: command.density,
      rankById: rowById,
      connectors,
    });
    const columnX = columnWidths.map((_, column) =>
      origin.x + columnWidths.slice(0, column).reduce(
        (sum, width, boundary) => sum + width + (columnGaps[boundary] ?? 0),
        0,
      ),
    );
    const rowY = rowHeights.map((_, row) =>
      origin.y + rowHeights.slice(0, row).reduce(
        (sum, height, boundary) => sum + height + (rowGaps[boundary] ?? 0),
        0,
      ),
    );
    for (const slot of slots) positions.set(slot.object.id, { x: columnX[slot.column], y: rowY[slot.row] });
    return positions;
  }

  const orderedIds = objects.map((object) => object.id);
  const originalOrder = new Map(orderedIds.map((id, index) => [id, index]));
  const graph = hierarchyGraph(orderedIds, connectors);
  let componentSecondaryCursor = command.direction === "right" ? origin.y : origin.x;

  for (const component of graph.components) {
    const levels = optimizedHierarchyLevels(component, graph, originalOrder);
    const componentIds = new Set(component);
    const componentConnectors = connectors.filter(
      (connector) =>
        componentIds.has(connector.start.objectId!) && componentIds.has(connector.end.objectId!),
    );
    const primaryGaps = labelAwareBoundaryGaps({
      count: levels.length,
      minimum: gaps.primaryGap,
      direction: command.direction,
      density: command.density,
      rankById: graph.levelById,
      connectors: componentConnectors,
    });
    const levelSecondarySpans = levels.map((level) =>
      level.reduce(
        (span, id, index) =>
          span +
          (command.direction === "right" ? room.objects[id].height : room.objects[id].width) +
          (index === level.length - 1 ? 0 : gaps.secondaryGap),
        0,
      ),
    );
    const componentSecondarySpan = Math.max(...levelSecondarySpans, 1);
    let primaryCursor = command.direction === "right" ? origin.x : origin.y;

    for (const [levelIndex, level] of levels.entries()) {
      const members = level.map((id) => room.objects[id]);
      let secondaryCursor =
        componentSecondaryCursor + (componentSecondarySpan - levelSecondarySpans[levelIndex]) / 2;
      for (const object of members) {
        positions.set(
          object.id,
          command.direction === "right"
            ? { x: primaryCursor, y: secondaryCursor }
            : { x: secondaryCursor, y: primaryCursor },
        );
        secondaryCursor +=
          (command.direction === "right" ? object.height : object.width) + gaps.secondaryGap;
      }
      primaryCursor +=
        Math.max(...members.map((object) => (command.direction === "right" ? object.width : object.height)), 1) +
        (primaryGaps[levelIndex] ?? 0);
    }
    componentSecondaryCursor += componentSecondarySpan + gaps.secondaryGap;
  }
  return positions;
}

function applyLayoutMutable(
  room: RoomState,
  baseline: RoomState,
  command: LayoutCommand,
  actor: ActorRef,
  now: number,
  touchedObjectIds: Set<string>,
): Array<{ objectId: string; x: number; y: number }> {
  const ids = command.targets.map((target) => target.objectId);
  if (new Set(ids).size !== ids.length) {
    throw new DomainError("INVALID_OPERATION", "Layout targets must be unique.");
  }
  if ((command.diagramId === undefined) !== (command.expectedDiagramRevision === undefined)) {
    throw new DomainError(
      "INVALID_OPERATION",
      "diagramId and expectedDiagramRevision must be provided together.",
    );
  }
  if (command.diagramId) {
    const diagram = room.diagrams?.[command.diagramId];
    if (!diagram) {
      throw new DomainError("DIAGRAM_NOT_FOUND", `Diagram ${command.diagramId} does not exist.`, {
        diagramId: command.diagramId,
      });
    }
    if (diagram.revision !== command.expectedDiagramRevision) {
      throw new DomainError(
        "REVISION_CONFLICT",
        `Diagram ${diagram.id} changed from revision ${command.expectedDiagramRevision} to ${diagram.revision}.`,
        {
          diagramId: diagram.id,
          expectedRevision: command.expectedDiagramRevision,
          currentRevision: diagram.revision,
        },
      );
    }
    const members = new Set(diagram.memberObjectIds);
    const outsideDiagram = ids.filter((id) => !members.has(id));
    if (outsideDiagram.length) {
      throw new DomainError("INVALID_OPERATION", "Every layout target must be a member of the selected diagram.", {
        diagramId: diagram.id,
        objectIds: outsideDiagram,
      });
    }
  }

  for (const target of command.targets) {
    const object = getObject(room, target.objectId);
    if (object.kind === "connector") {
      throw new DomainError(
        "INVALID_OPERATION",
        "Layout targets must be nodes or canvas content; bound connectors are positioned automatically.",
        { objectId: object.id },
      );
    }
    const existedAtBaseline = Boolean(baseline.objects[target.objectId]);
    if (existedAtBaseline && touchedObjectIds.has(target.objectId)) {
      throw new DomainError(
        "INVALID_OPERATION",
        `Layout target ${target.objectId} is also changed by another operation in this transaction.`,
        { objectId: target.objectId },
      );
    }
    verifyLease(room, object, actor, target.leaseId, now);
    verifyRevision(object, target.expectedRevision);
  }

  const positions = layoutPositions(room, command);
  for (const target of command.targets) {
    const position = positions.get(target.objectId)!;
    const object = room.objects[target.objectId];
    if (baseline.objects[target.objectId]) {
      room.objects[target.objectId] = updateObject(object, position, actor, now);
    } else {
      Object.assign(object, position);
    }
    touchedObjectIds.add(target.objectId);
  }
  return command.targets.map((target) => ({ objectId: target.objectId, ...positions.get(target.objectId)! }));
}

export function applyLayoutCommand(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  command: LayoutCommand,
  now = Date.now(),
  actorOverride?: ActorRef,
): SemanticMutationResult & { positions: Array<{ objectId: string; x: number; y: number }> } {
  const result = applySemanticTransaction(
    source,
    participantId,
    actorKind,
    {
      commands: [],
      diagramCommands: [],
      autoLayout: command,
    },
    now,
    actorOverride,
  );
  return {
    ...result,
    positions: result.positions ?? [],
  };
}

export function acquireObjectLease(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  objectId: string,
  expectedRevision: number,
  operation: LeaseOperation,
  now = Date.now(),
): { room: RoomState; lease: ObjectLease } {
  const result = acquireObjectLeases(
    source,
    participantId,
    actorKind,
    [{ objectId, expectedRevision, operation }],
    now,
  );
  return { room: result.room, lease: result.leases[0] };
}

function requireUniqueLeaseTargets(targets: readonly { objectId: string }[]): void {
  if (!targets.length) {
    throw new DomainError("INVALID_OPERATION", "A lease batch requires at least one target.");
  }
  const objectIds = targets.map((target) => target.objectId);
  if (new Set(objectIds).size !== objectIds.length) {
    throw new DomainError("INVALID_OPERATION", "Lease targets must be unique.");
  }
}

export function acquireObjectLeases(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  targets: readonly ObjectLeaseAcquireTarget[],
  now = Date.now(),
): { room: RoomState; leases: ObjectLease[] } {
  requireUniqueLeaseTargets(targets);
  const room = structuredClone(source);
  const participant = requireParticipant(room, participantId);
  requireMutationRole(participant, actorKind);
  const actor = actorFor(participant, actorKind);
  pruneExpiredLeases(room, now);
  const objects = targets.map((target) => {
    const object = getObject(room, target.objectId);
    verifyLease(room, object, actor, undefined, now);
    verifyRevision(object, target.expectedRevision);
    return object;
  });
  const leases = targets.map((target, index): ObjectLease => {
    const existing = room.leases[target.objectId];
    return existing && existing.actor.participantId === participantId && existing.actor.kind === actorKind
      ? { ...existing, operation: target.operation, objectRevision: objects[index].revision,
          expiresAt: now + LEASE_DURATION_MS }
      : {
          leaseId: randomUUID(),
          objectId: target.objectId,
          actor,
          operation: target.operation,
          objectRevision: objects[index].revision,
          acquiredAt: now,
          expiresAt: now + LEASE_DURATION_MS,
        };
  });
  for (const lease of leases) room.leases[lease.objectId] = lease;
  touchCoordination(room);
  return { room, leases };
}

export function renewObjectLease(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  objectId: string,
  leaseId: string,
  now = Date.now(),
): { room: RoomState; lease: ObjectLease } {
  const result = renewObjectLeases(
    source,
    participantId,
    actorKind,
    [{ objectId, leaseId }],
    now,
  );
  return { room: result.room, lease: result.leases[0] };
}

export function renewObjectLeases(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  targets: readonly ObjectLeaseTokenTarget[],
  now = Date.now(),
): { room: RoomState; leases: ObjectLease[] } {
  requireUniqueLeaseTargets(targets);
  const room = structuredClone(source);
  const participant = requireParticipant(room, participantId);
  requireMutationRole(participant, actorKind);
  pruneExpiredLeases(room, now);
  const leases = targets.map((target) => {
    const lease = room.leases[target.objectId];
    if (
      !lease ||
      lease.leaseId !== target.leaseId ||
      lease.actor.participantId !== participantId ||
      lease.actor.kind !== actorKind
    ) {
      throw new DomainError("LEASE_NOT_FOUND", "The active-object lease is missing or belongs to another actor.", {
        objectId: target.objectId,
      });
    }
    return { ...lease, expiresAt: now + LEASE_DURATION_MS };
  });
  for (const renewed of leases) room.leases[renewed.objectId] = renewed;
  touchCoordination(room);
  return { room, leases };
}

export function releaseObjectLease(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  objectId: string,
  leaseId: string,
  now = Date.now(),
): RoomState {
  return releaseObjectLeases(source, participantId, actorKind, [{ objectId, leaseId }], now).room;
}

export function releaseObjectLeases(
  source: RoomState,
  participantId: string,
  actorKind: ActorKind,
  targets: readonly ObjectLeaseTokenTarget[],
  now = Date.now(),
): { room: RoomState; leases: [] } {
  requireUniqueLeaseTargets(targets);
  const room = structuredClone(source);
  const participant = requireParticipant(room, participantId);
  requireMutationRole(participant, actorKind);
  pruneExpiredLeases(room, now);
  const presentTargets = targets.filter((target) => {
    const lease = room.leases[target.objectId];
    if (!lease) return false;
    if (
      lease.leaseId !== target.leaseId ||
      lease.actor.participantId !== participantId ||
      lease.actor.kind !== actorKind
    ) {
      throw new DomainError("LEASE_NOT_FOUND", "The active-object lease is missing or belongs to another actor.", {
        objectId: target.objectId,
      });
    }
    return true;
  });
  for (const target of presentTargets) delete room.leases[target.objectId];
  if (presentTargets.length) touchCoordination(room);
  return { room, leases: [] };
}

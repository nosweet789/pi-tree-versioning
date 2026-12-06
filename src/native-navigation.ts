import type { ExtensionContext, SessionBeforeTreeEvent, SessionEntry, SessionTreeEvent } from "@earendil-works/pi-coding-agent";
import type { RestorePermit, SessionPosition } from "./session-files.ts";

type Manager = ExtensionContext["sessionManager"];

function isTrailingNavigationMetadata(entry: SessionEntry) {
  return entry.type === "label" || entry.type === "session_info" || entry.type === "usage";
}

export function metadataChildren(entries: readonly SessionEntry[], parentId: string | null) {
  return new Set(entries.filter(child => child.parentId === parentId &&
    (isTrailingNavigationMetadata(child) || child.type === "branch_summary")).map(child => child.id));
}

export function isRestoreDestinationCurrent(destination: Pick<SessionPosition, "sessionId" | "leafId">, mode: "native" | "here",
  current: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getLeafId" | "getBranch">, existingChildren?: ReadonlySet<string>) {
  if (current.getSessionId() !== destination.sessionId) return false;
  if (current.getLeafId() === destination.leafId) return true;
  if (mode === "here") return false;
  const branch = current.getBranch();
  const index = destination.leafId === null ? -1 : branch.findIndex(entry => entry.id === destination.leafId);
  const suffix = branch.slice(index + 1);
  return (destination.leafId === null || index !== -1) &&
    !(suffix[0] && existingChildren?.has(suffix[0].id)) &&
    suffix.every(isTrailingNavigationMetadata);
}

interface TreeRequest {
  sessionId: string;
  origin: string | null;
  target: string;
  summarize: boolean;
  leafId: string | null;
  existingChildren: Set<string>;
  permit?: RestorePermit;
}

// Pi serializes preparations until the move or cancellation, but notifications
// from completed moves can arrive in any order. Keep only the last observed
// move and the preparation that could still replace it.
export class NativeNavigation {
  private preparing?: TreeRequest;
  private observed?: TreeRequest;

  observe(manager: Manager) {
    const request = this.preparing;
    if (!request || manager.getSessionId() !== request.sessionId || manager.getLeafId() === request.origin) return false;
    const reached = request.leafId !== request.origin &&
      isRestoreDestinationCurrent(request, "native", manager, request.existingChildren);
    if (!reached && !manager.getBranch().some(entry => entry.parentId === request.leafId && !request.existingChildren.has(entry.id) &&
        (entry.type === "branch_summary" && request.summarize ||
         entry.type === "label" && entry.targetId === request.target))) return false;
    this.observed = request;
    this.preparing = undefined;
    return true;
  }

  prepare({ preparation }: SessionBeforeTreeEvent, manager: Manager, permit?: RestorePermit) {
    const moved = this.observe(manager);
    // If the previous request did not move, its authorization cannot be
    // borrowed later by an old notification from the same origin.
    const target = manager.getEntry(preparation.targetId);
    this.preparing = undefined;
    if (target) {
      const toParent = target.type === "custom_message" || target.type === "message" && target.message.role === "user";
      const leafId = toParent ? target.parentId : target.id;
      this.preparing = { sessionId: manager.getSessionId(), origin: preparation.oldLeafId, target: target.id, summarize: preparation.userWantsSummary,
        leafId, existingChildren: metadataChildren(manager.getEntries(), leafId), permit };
    }
    return moved;
  }

  finishNoop(origin: string | null, ctx: ExtensionContext) {
    // A newer preparation may already own the controller when this event
    // arrives. Do not retire it while it can still produce a summary or label.
    if (ctx.isIdle() && ctx.sessionManager.getLeafId() === origin &&
        this.preparing?.origin === origin && this.preparing.leafId === origin) this.preparing = undefined;
  }

  claim(event: SessionTreeEvent, manager: Manager) {
    const request = this.observed;
    if (!request || request.sessionId !== manager.getSessionId() || event.oldLeafId !== request.origin ||
        event.newLeafId === event.oldLeafId || manager.getLeafId() === request.origin) return;
    const entry = event.newLeafId === null ? undefined : manager.getEntry(event.newLeafId);
    const matches = event.summaryEntry ? request.summarize && event.summaryEntry.parentId === request.leafId && !request.existingChildren.has(event.summaryEntry.id) :
      event.newLeafId === request.leafId || entry?.type === "label" && !request.existingChildren.has(entry.id) &&
      entry.parentId === request.leafId && entry.targetId === request.target;
    if (!matches) return;
    // A freshly generated summary/label could have no children during
    // preparation. Metadata appended above it since the move stays valid.
    const existingChildren = event.newLeafId === request.leafId ? request.existingChildren : new Set<string>();
    if (isRestoreDestinationCurrent({ sessionId: request.sessionId, leafId: event.newLeafId }, "native", manager, existingChildren)) {
      this.observed = undefined;
      return { permit: request.permit, existingChildren };
    }
  }
}

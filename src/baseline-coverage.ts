// A copied path can reorder labels or fold them onto retained nodes. Store
// changes of applicability in native child order, not source exclusion IDs.
export interface BaselineCoverage {
  root: boolean;
  changes: Record<string, boolean>;
}

export function isBaselineCoverage(value: unknown): value is BaselineCoverage {
  if (!value || typeof value !== "object") return false;
  const { root, changes } = value as Partial<BaselineCoverage>;
  return typeof root === "boolean" && !!changes && typeof changes === "object" && !Array.isArray(changes) &&
    Object.values(changes).every(covered => typeof covered === "boolean");
}

export function coverageOf(snapshot: { baseline: { anchorId: string | null }; priorEntryIds: string[]; projectedCoverage?: BaselineCoverage }) {
  if (snapshot.projectedCoverage) return snapshot.projectedCoverage;
  const changes: Record<string, boolean> = Object.create(null);
  for (const id of snapshot.priorEntryIds) changes[id] = false;
  const anchor = snapshot.baseline.anchorId;
  if (anchor !== null) changes[anchor] = true;
  return { root: anchor === null, changes };
}

export function coverageAt(coverage: BaselineCoverage, parentCovered: boolean, nodeId: string): boolean {
  return Object.hasOwn(coverage.changes, nodeId) ? coverage.changes[nodeId] : parentCovered;
}

export function projectCoverage(root: boolean, entries: readonly { id: string }[], copiedStates: ReadonlyMap<string, boolean>): BaselineCoverage {
  let covered = root;
  const changes: Record<string, boolean> = Object.create(null);
  for (const { id } of entries) {
    const next = copiedStates.get(id);
    if (next !== undefined && next !== covered) changes[id] = covered = next;
  }
  return { root, changes };
}

import { collectKeptRegions, compileConstraintsInRange } from "../signals/constraints.ts";
import { type TrackedReader, isStampStale } from "../signals/store.ts";
import type {
  ConstraintIR, KeptRegion, KernelState, LayerName, ProposalDraft, RangeReadEntry, RangeUs,
  ReadStamp, RecentEdit, Revision, SignalLane, SnapRole, SoundId, Us,
} from "../types/index.ts";
import { createInitialKernelState, extractRecentEdits } from "./engine.ts";

/**
 * Current v2 scheduler DAG node IDs.
 *
 * - `sounds` is parked/optional (`d-poc-before-kernel-trim-20261207`): retained pending POC and
 *   defaults to `[]` when no handler is registered.
 * - Specialists consuming `ctx.constraints` + `ctx.recentEdits` must run an explicit Human Intent
 *   Interpretation step over structured rhythm grammar rather than treating `ctx.constraints` as
 *   literal 1D beat-curve bumps.
 * - This DAG topology will evolve once the `M0` grammar-space specification freezes.
 */
export type DagNodeId = "evidence" | "landmarks" | "sounds" | "segmentation" | "progression" | "propagation";

export interface SnapCandidate {
  readonly role: SnapRole;
  readonly atUs: Us;
  readonly confidence: number;
  readonly soundId?: SoundId;
  readonly spanEndUs?: Us;
}

export interface EvidenceOutput { readonly audioHash: string; readonly durationUs: Us; readonly frameCount: number }

export interface SpecialistNodeOutputs {
  readonly evidence: EvidenceOutput;
  readonly landmarks: readonly SnapCandidate[];
  readonly sounds: readonly ProposalDraft[];
  readonly segmentation: readonly ProposalDraft[];
  readonly progression: readonly ProposalDraft[];
  readonly propagation: readonly ProposalDraft[];
}

export interface NodeExecutionContext<N extends DagNodeId> {
  readonly nodeId: N;
  readonly lane: SignalLane;
  readonly scope: RangeUs;
  readonly reason?: string;
  readonly audioHash: string;
  readonly signal: AbortSignal;
  readonly reader: TrackedReader;
  readonly constraints: readonly ConstraintIR[];
  readonly kept: readonly KeptRegion[];
  readonly recentEdits: readonly RecentEdit[];
  readonly upstream: Partial<SpecialistNodeOutputs>;
}

export type SpecialistHandler<N extends DagNodeId> = (ctx: NodeExecutionContext<N>) => Promise<SpecialistNodeOutputs[N]> | SpecialistNodeOutputs[N];
export type SpecialistRegistry = { readonly [N in DagNodeId]?: SpecialistHandler<N> };

export interface ScheduleRequest {
  readonly lane: SignalLane;
  readonly scope: RangeUs;
  readonly scopeKey?: string;
  readonly targets?: readonly DagNodeId[];
  readonly reason?: string;
  readonly withReadTracking?: <T>(fn: (reader: TrackedReader) => T) => { result: T; stamp: ReadStamp };
}

export interface LaneRunResult {
  readonly lane: SignalLane;
  readonly scopeKey: string;
  readonly generation: number;
  readonly cancelled: boolean;
  readonly fencedOff: boolean;
  readonly outputs: Partial<SpecialistNodeOutputs>;
  readonly readStamp: ReadStamp;
}

interface ActiveLaneRun {
  readonly id: number;
  readonly lane: SignalLane;
  readonly scopeKey: string;
  readonly generation: number;
  readonly reason?: string;
  readonly controller: AbortController;
}

interface SharedInFlightTask<N extends DagNodeId = DagNodeId> {
  readonly nodeId: N;
  readonly cacheKey: string;
  readonly controller: AbortController;
  readonly subscribers: Set<number>;
  readonly stamp: ReadStamp;
  readonly rejectionsCount: number;
  readonly keptKey: string | null;
  readonly promise: Promise<SpecialistNodeOutputs[N]>;
}

function computeKeptSetKey(state: KernelState): string {
  const segKeys = state.segments
    .filter((g) => g.approval !== undefined)
    .map((g) => `g:${g.id}:${g.approval!.id}:${g.startUs}-${g.endUs}:${g.regime}`);
  const spanKeys = Array.from(state.spans.values())
    .filter((p) => p.policy === "keep" && p.approval !== undefined)
    .map((p) => `p:${p.id}:${p.approval!.id}:${p.startUs}-${p.endUs}`)
    .sort();
  return [...segKeys, ...spanKeys].join(",");
}

// Current v2 dependency graph: `sounds` is parked/optional (defaults to `[]` when unregistered;
// retained pending POC). Constraint-consuming nodes (`segmentation`, `progression`, `propagation`)
// must interpret `ctx.constraints` + `ctx.recentEdits` into typed rhythm-grammar soft constraints
// rather than consuming pointwise offsets as literal 1D curve bumps; topology will evolve once the
// `M0` grammar-space spec freezes.
const NODE_DEPS: Record<DagNodeId, readonly DagNodeId[]> = {
  evidence: [],
  landmarks: ["evidence"],
  sounds: ["evidence"],
  segmentation: ["evidence", "sounds"],
  progression: ["evidence", "landmarks", "sounds", "segmentation"],
  propagation: ["evidence", "sounds", "progression"],
};

const LANE_TARGETS: Record<SignalLane, readonly DagNodeId[]> = {
  song_open: ["evidence", "sounds", "segmentation", "progression"],
  micro_assist: ["evidence", "landmarks", "sounds"],
  heavy_recompute: ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"],
};

const CONSTRAINT_DEPENDENT_NODES: ReadonlySet<DagNodeId> = new Set(["segmentation", "progression", "propagation"]);
const PROPOSAL_NODES: ReadonlySet<DagNodeId> = new Set(["sounds", "segmentation", "progression", "propagation"]);
const abortError = (): Error => Object.assign(new Error("DAG task aborted"), { name: "AbortError" });

function resolveScheduledNodes(lane: SignalLane, targets?: readonly DagNodeId[]): readonly DagNodeId[] {
  if (targets === undefined) return LANE_TARGETS[lane];
  const closed = new Set<DagNodeId>();
  const visit = (n: DagNodeId): void => {
    if (closed.has(n)) return;
    for (const dep of NODE_DEPS[n]) visit(dep);
    closed.add(n);
  };
  for (const t of targets) visit(t);
  return Array.from(closed);
}

function mergeReadStamp(layers: Partial<Record<LayerName, Revision>>, entities: Record<string, Revision>, ranges: RangeReadEntry[], seenRanges: Set<string>, src: ReadStamp): void {
  for (const [k, v] of Object.entries(src.layers)) if (v !== undefined) layers[k as LayerName] = v;
  for (const [k, v] of Object.entries(src.entities)) entities[k] = v;
  for (const r of src.ranges ?? []) {
    const rk = `${r.kind}:${r.range.startUs}-${r.range.endUs}:${r.signature}`;
    if (!seenRanges.has(rk)) { seenRanges.add(rk); ranges.push(r); }
  }
}

export class DagScheduler {
  readonly audioHash: string;
  private disposed = false;
  private nextRunId = 1;
  private fencedDropCount = 0;
  private readonly laneGeneration = new Map<string, number>();
  private readonly activeRuns = new Map<string, ActiveLaneRun>();
  private readonly inFlightTasks = new Map<string, SharedInFlightTask>();
  private readonly cache = new Map<string, { value: unknown; stamp: ReadStamp; rejectionsCount: number; keptKey: string | null }>();
  private readonly handlers: SpecialistRegistry;
  private readonly getCurrentState?: () => KernelState;
  private readonly getRecentEdits?: () => readonly RecentEdit[];
  private readonly defaultWithReadTracking?: <T>(fn: (reader: TrackedReader) => T) => { result: T; stamp: ReadStamp };
  private readonly onPublish?: (lane: SignalLane, generation: number, outputs: Partial<SpecialistNodeOutputs>, stamp: ReadStamp) => void;

  constructor(options?: {
    readonly audioHash?: string;
    readonly handlers?: SpecialistRegistry;
    readonly getCurrentState?: () => KernelState;
    readonly getRecentEdits?: () => readonly RecentEdit[];
    readonly withReadTracking?: <T>(fn: (reader: TrackedReader) => T) => { result: T; stamp: ReadStamp };
    readonly onPublish?: (lane: SignalLane, generation: number, outputs: Partial<SpecialistNodeOutputs>, stamp: ReadStamp) => void;
  }) {
    this.audioHash = options?.audioHash ?? "";
    this.handlers = options?.handlers ?? {};
    if (options?.getCurrentState !== undefined) this.getCurrentState = options.getCurrentState;
    if (options?.getRecentEdits !== undefined) this.getRecentEdits = options.getRecentEdits;
    if (options?.withReadTracking !== undefined) this.defaultWithReadTracking = options.withReadTracking;
    if (options?.onPublish !== undefined) this.onPublish = options.onPublish;
  }

  get isDisposed(): boolean { return this.disposed; }
  get droppedStaleCompletions(): number { return this.fencedDropCount; }
  isNodeInFlight(nodeId: DagNodeId, scopeKey = "default"): boolean { return !this.disposed && this.inFlightTasks.has(this.makeCacheKey(nodeId, scopeKey)); }
  getGeneration(lane: SignalLane, scopeKey = "global"): number { return this.laneGeneration.get(`${lane}:${scopeKey}`) ?? 0; }
  private makeCacheKey(nodeId: DagNodeId, scopeKey: string): string { return nodeId === "evidence" ? "evidence" : `${nodeId}:${scopeKey}`; }

  private isEntryFresh(nodeId: DagNodeId, stamp: ReadStamp, rejectionsCount: number, keptKey: string | null): boolean {
    if (nodeId === "evidence" || this.getCurrentState === undefined) return true;
    const state = this.getCurrentState();
    if (PROPOSAL_NODES.has(nodeId) && state.suppressedRejections.length !== rejectionsCount) return false;
    if (keptKey !== null && computeKeptSetKey(state) !== keptKey) return false;
    return !isStampStale(stamp, state);
  }

  hasCachedNode(nodeId: DagNodeId, scopeKey = "default"): boolean {
    if (this.disposed) return false;
    const cached = this.cache.get(this.makeCacheKey(nodeId, scopeKey));
    return cached !== undefined && this.isEntryFresh(nodeId, cached.stamp, cached.rejectionsCount, cached.keptKey);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [k, g] of this.laneGeneration) this.laneGeneration.set(k, g + 1);
    for (const run of this.activeRuns.values()) run.controller.abort();
    this.activeRuns.clear();
    for (const task of this.inFlightTasks.values()) { task.subscribers.clear(); task.controller.abort(); }
    this.inFlightTasks.clear(); this.cache.clear();
  }

  cancelLane(lane: SignalLane, scopeKey = "global"): void {
    const laneKey = `${lane}:${scopeKey}`;
    this.laneGeneration.set(laneKey, (this.laneGeneration.get(laneKey) ?? 0) + 1);
    const existing = this.activeRuns.get(laneKey);
    if (existing !== undefined) { this.activeRuns.delete(laneKey); existing.controller.abort(); this.unsubscribeRun(existing.id); }
  }

  tryFenceCompletion(lane: SignalLane, scopeKey: string, generation: number): boolean {
    const laneKey = `${lane}:${scopeKey}`;
    const active = this.activeRuns.get(laneKey);
    if (this.disposed || generation !== (this.laneGeneration.get(laneKey) ?? 0) || active === undefined || active.controller.signal.aborted) {
      this.fencedDropCount += 1;
      return false;
    }
    return true;
  }

  async schedule(params: ScheduleRequest): Promise<LaneRunResult> {
    const scopeKey = params.scopeKey ?? `${params.scope.startUs}-${params.scope.endUs}`;
    if (this.disposed) return { lane: params.lane, scopeKey, generation: this.getGeneration(params.lane, scopeKey), cancelled: true, fencedOff: false, outputs: {}, readStamp: { layers: {}, entities: {} } };
    const withReadTracking = params.withReadTracking ?? this.defaultWithReadTracking;
    if (withReadTracking === undefined) throw new Error("withReadTracking is required on DagScheduler.schedule");

    const laneKey = `${params.lane}:${scopeKey}`;
    this.cancelLane(params.lane, scopeKey);
    const generation = this.laneGeneration.get(laneKey) ?? 1;
    const run: ActiveLaneRun = {
      id: this.nextRunId++,
      lane: params.lane,
      scopeKey,
      generation,
      controller: new AbortController(),
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    };
    this.activeRuns.set(laneKey, run);

    const [mergedLayers, mergedEntities, mergedRanges, seenRanges] = [{} as Partial<Record<LayerName, Revision>>, {} as Record<string, Revision>, [] as RangeReadEntry[], new Set<string>()];
    const outputs: Partial<Record<DagNodeId, unknown>> = {};
    const nodePromises = new Map<DagNodeId, Promise<unknown>>();
    const targetList = resolveScheduledNodes(params.lane, params.targets);
    const allowed = new Set<DagNodeId>(targetList);

    const resolveDagNode = (nodeId: DagNodeId): Promise<unknown> => {
      const existing = nodePromises.get(nodeId);
      if (existing !== undefined) return existing;
      const p = (async () => {
        const activeDeps = NODE_DEPS[nodeId].filter((d) => allowed.has(d) || d === "evidence");
        if (activeDeps.length > 0) await Promise.all(activeDeps.map((d) => resolveDagNode(d)));
        if (this.disposed || run.controller.signal.aborted) throw abortError();
        const val = await this.acquireNode(nodeId, run, params.scope, scopeKey, withReadTracking, outputs as Partial<SpecialistNodeOutputs>, mergedLayers, mergedEntities, mergedRanges, seenRanges);
        outputs[nodeId] = val;
        return val;
      })();
      nodePromises.set(nodeId, p);
      return p;
    };

    try {
      await Promise.all(targetList.map((n) => resolveDagNode(n)));
      const stamp: ReadStamp = { layers: mergedLayers, entities: mergedEntities, ...(mergedRanges.length > 0 ? { ranges: mergedRanges } : {}) };
      if (!this.tryFenceCompletion(params.lane, scopeKey, generation)) return { lane: params.lane, scopeKey, generation, cancelled: false, fencedOff: true, outputs: {}, readStamp: stamp };
      this.activeRuns.delete(laneKey);
      const typed = outputs as Partial<SpecialistNodeOutputs>;
      this.onPublish?.(params.lane, generation, typed, stamp);
      return { lane: params.lane, scopeKey, generation, cancelled: false, fencedOff: false, outputs: typed, readStamp: stamp };
    } catch {
      this.unsubscribeRun(run.id);
      if (this.activeRuns.get(laneKey)?.id === run.id) this.activeRuns.delete(laneKey);
      return { lane: params.lane, scopeKey, generation, cancelled: true, fencedOff: false, outputs: {}, readStamp: { layers: {}, entities: {} } };
    }
  }

  private unsubscribeRun(runId: number): void {
    for (const [key, task] of this.inFlightTasks) if (task.subscribers.delete(runId) && task.subscribers.size === 0) { this.inFlightTasks.delete(key); task.controller.abort(); }
  }

  private readRecentEdits(): readonly RecentEdit[] {
    if (this.getRecentEdits !== undefined) return this.getRecentEdits();
    if (this.getCurrentState === undefined) return [];
    const st = this.getCurrentState();
    return extractRecentEdits(createInitialKernelState(st.audio), st);
  }

  private async acquireNode<N extends DagNodeId>(
    nodeId: N, run: ActiveLaneRun, scope: RangeUs, scopeKey: string,
    withReadTracking: <T>(fn: (r: TrackedReader) => T) => { result: T; stamp: ReadStamp },
    upstream: Partial<SpecialistNodeOutputs>, mergedLayers: Partial<Record<LayerName, Revision>>,
    mergedEntities: Record<string, Revision>, mergedRanges: RangeReadEntry[], seenRanges: Set<string>,
  ): Promise<SpecialistNodeOutputs[N]> {
    const cacheKey = this.makeCacheKey(nodeId, scopeKey);
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      if (this.isEntryFresh(nodeId, cached.stamp, cached.rejectionsCount, cached.keptKey)) {
        mergeReadStamp(mergedLayers, mergedEntities, mergedRanges, seenRanges, cached.stamp);
        return cached.value as SpecialistNodeOutputs[N];
      }
      this.cache.delete(cacheKey);
    }

    let shared = this.inFlightTasks.get(cacheKey) as SharedInFlightTask<N> | undefined;
    if (shared !== undefined && !this.isEntryFresh(nodeId, shared.stamp, shared.rejectionsCount, shared.keptKey)) shared = undefined;
    if (shared === undefined) {
      const taskController = new AbortController();
      const subscribers = new Set<number>([run.id]);
      const currentState = this.getCurrentState?.();
      const rejectionsCount = currentState !== undefined ? currentState.suppressedRejections.length : 0;
      const initialKeptKey = currentState !== undefined ? computeKeptSetKey(currentState) : "";
      let readKept = false;
      const tracked = withReadTracking((reader) => {
        const handler = this.handlers[nodeId] as SpecialistHandler<N> | undefined;
        if (nodeId === "sounds") reader.soundsInRange(scope);
        let compiled: readonly ConstraintIR[] | undefined = CONSTRAINT_DEPENDENT_NODES.has(nodeId) ? compileConstraintsInRange(reader, scope) : undefined;
        let keptCache: readonly KeptRegion[] | undefined;
        let editsCache: readonly RecentEdit[] | undefined;
        const readEdits = () => this.readRecentEdits();
        const ctx: NodeExecutionContext<N> = {
          nodeId, lane: run.lane, scope, audioHash: this.audioHash, signal: taskController.signal, reader,
          ...(run.reason !== undefined ? { reason: run.reason } : {}),
          get constraints(): readonly ConstraintIR[] { return (compiled ??= compileConstraintsInRange(reader, scope)); },
          get kept(): readonly KeptRegion[] {
            readKept = true;
            return (keptCache ??= collectKeptRegions(reader, currentState));
          },
          get recentEdits(): readonly RecentEdit[] { return (editsCache ??= readEdits()); },
          upstream,
        };
        return handler !== undefined ? handler(ctx) : this.defaultOutput(ctx);
      });
      let taskRef!: SharedInFlightTask<N>;
      const promise = (async (): Promise<SpecialistNodeOutputs[N]> => {
        try {
          const resolved = await tracked.result;
          if (this.disposed || taskController.signal.aborted) throw abortError();
          this.cache.set(cacheKey, { value: resolved, stamp: tracked.stamp, rejectionsCount, keptKey: readKept ? initialKeptKey : null });
          return resolved;
        } finally {
          if (this.inFlightTasks.get(cacheKey) === taskRef) this.inFlightTasks.delete(cacheKey);
        }
      })();
      void promise.catch(() => {});
      taskRef = { nodeId, cacheKey, controller: taskController, subscribers, stamp: tracked.stamp, rejectionsCount, keptKey: readKept ? initialKeptKey : null, promise };
      shared = taskRef;
      this.inFlightTasks.set(cacheKey, shared);
    } else shared.subscribers.add(run.id);

    const activeTask = shared;
    const val = await new Promise<SpecialistNodeOutputs[N]>((resolve, reject) => {
      if (this.disposed || run.controller.signal.aborted) { this.unsubscribeRun(run.id); reject(abortError()); return; }
      const onAbort = (): void => { this.unsubscribeRun(run.id); reject(abortError()); };
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      activeTask.promise.then((v) => (run.controller.signal.removeEventListener("abort", onAbort), resolve(v)), (e) => (run.controller.signal.removeEventListener("abort", onAbort), reject(e)));
    });
    mergeReadStamp(mergedLayers, mergedEntities, mergedRanges, seenRanges, activeTask.stamp);
    return val;
  }

  private defaultOutput<N extends DagNodeId>(ctx: NodeExecutionContext<N>): SpecialistNodeOutputs[N] {
    if (ctx.nodeId === "evidence") return { audioHash: ctx.audioHash, durationUs: ctx.reader.audio().durationUs, frameCount: 1 } as unknown as SpecialistNodeOutputs[N];
    if (ctx.nodeId === "landmarks") {
      const candidates: SnapCandidate[] = ctx.reader.soundsInRange(ctx.scope).flatMap((s) =>
        s.anchors.map((a) => ({ role: a.role, atUs: a.atUs, confidence: a.confidence ?? 1, soundId: s.id, spanEndUs: s.endUs })),
      );
      return candidates as unknown as SpecialistNodeOutputs[N];
    }
    return [] as unknown as SpecialistNodeOutputs[N];
  }
}

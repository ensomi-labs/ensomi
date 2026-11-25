import type { TrackedReader } from "../signals/store.ts";
import type {
  ConstraintIR, LayerName, RangeUs, ReadStamp, Revision,
  SignalLane, SnapRole, Sound, SoundAnchor, StateDelta, Us,
} from "../types/index.ts";

export type DagNodeId = "evidence" | "landmarks" | "sounds" | "segmentation" | "progression" | "propagation";
export interface SnapCandidate { readonly role: SnapRole; readonly atUs: Us; readonly confidence: number }
export interface EvidenceOutput { readonly audioHash: string; readonly durationUs: Us; readonly frameCount: number }

export interface SpecialistNodeOutputs {
  readonly evidence: EvidenceOutput;
  readonly landmarks: readonly SnapCandidate[];
  readonly sounds: readonly Sound[];
  readonly segmentation: readonly StateDelta[];
  readonly progression: readonly StateDelta[];
  readonly propagation: readonly StateDelta[];
}

export interface NodeExecutionContext<N extends DagNodeId> {
  readonly nodeId: N;
  readonly lane: SignalLane;
  readonly scope: RangeUs;
  readonly audioHash: string;
  readonly audioEpoch: number;
  readonly signal: AbortSignal;
  readonly reader: TrackedReader;
  readonly constraints: readonly ConstraintIR[];
  readonly upstream: Partial<SpecialistNodeOutputs>;
}

export type SpecialistHandler<N extends DagNodeId> = (ctx: NodeExecutionContext<N>) => Promise<SpecialistNodeOutputs[N]> | SpecialistNodeOutputs[N];
export type SpecialistRegistry = { readonly [N in DagNodeId]?: SpecialistHandler<N> };
export interface OfferDraft { readonly alternativeGroup: string; readonly delta: StateDelta; readonly summary?: string }

export interface LaneRunResult {
  readonly lane: SignalLane;
  readonly scopeKey: string;
  readonly audioEpoch: number;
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
  readonly audioEpoch: number;
  readonly generation: number;
  readonly controller: AbortController;
}

interface SharedInFlightTask<N extends DagNodeId = DagNodeId> {
  readonly nodeId: N;
  readonly cacheKey: string;
  readonly audioEpoch: number;
  readonly controller: AbortController;
  readonly subscribers: Set<number>;
  readonly promise: Promise<SpecialistNodeOutputs[N]>;
}

const NODE_DEPS: Record<DagNodeId, readonly DagNodeId[]> = {
  evidence: [],
  landmarks: ["evidence"],
  sounds: ["evidence"],
  segmentation: ["evidence"],
  progression: ["evidence", "landmarks", "sounds", "segmentation"],
  propagation: ["evidence", "sounds", "progression"],
};

const LANE_TARGETS: Record<SignalLane, readonly DagNodeId[]> = {
  song_open: ["evidence", "sounds", "segmentation", "progression"],
  micro_assist: ["evidence", "landmarks"],
  heavy_recompute: ["evidence", "landmarks", "sounds", "segmentation", "progression", "propagation"],
};

const abortError = (): Error => Object.assign(new Error("DAG task aborted"), { name: "AbortError" });

export class DagScheduler {
  private audioEpoch: number;
  private audioHash: string;
  private nextRunId = 1;
  private fencedDropCount = 0;
  private readonly laneGeneration = new Map<string, number>();
  private readonly activeRuns = new Map<string, ActiveLaneRun>();
  private readonly inFlightTasks = new Map<string, SharedInFlightTask>();
  private readonly cache = new Map<string, { epoch: number; value: unknown }>();
  private readonly handlers: SpecialistRegistry;
  private readonly onPublish?: (lane: SignalLane, epoch: number, generation: number, outputs: Partial<SpecialistNodeOutputs>, stamp: ReadStamp) => void;

  constructor(options?: {
    handlers?: SpecialistRegistry;
    initialEpoch?: number;
    initialAudioHash?: string;
    onPublish?: (lane: SignalLane, epoch: number, generation: number, outputs: Partial<SpecialistNodeOutputs>, stamp: ReadStamp) => void;
  }) {
    this.handlers = options?.handlers ?? {};
    this.audioEpoch = options?.initialEpoch ?? 0;
    this.audioHash = options?.initialAudioHash ?? "";
    if (options?.onPublish !== undefined) this.onPublish = options.onPublish;
  }

  get currentEpoch(): number { return this.audioEpoch; }
  get droppedStaleCompletions(): number { return this.fencedDropCount; }

  hasCachedNode(nodeId: DagNodeId, inputKey = "default"): boolean {
    const entry = this.cache.get(this.makeCacheKey(nodeId, inputKey));
    return entry !== undefined && entry.epoch === this.audioEpoch;
  }

  isNodeInFlight(nodeId: DagNodeId, inputKey = "default"): boolean {
    return this.inFlightTasks.has(this.makeCacheKey(nodeId, inputKey));
  }

  getGeneration(lane: SignalLane, scopeKey = "global"): number {
    return this.laneGeneration.get(`${lane}:${scopeKey}`) ?? 0;
  }

  setAudioEpoch(nextEpoch: number, nextAudioHash: string): void {
    this.audioEpoch = nextEpoch;
    this.audioHash = nextAudioHash;
    for (const [k, g] of this.laneGeneration) this.laneGeneration.set(k, g + 1);
    for (const run of this.activeRuns.values()) run.controller.abort();
    this.activeRuns.clear();
    for (const task of this.inFlightTasks.values()) { task.subscribers.clear(); task.controller.abort(); }
    this.inFlightTasks.clear();
    this.cache.clear();
  }

  cancelLane(lane: SignalLane, scopeKey = "global"): void {
    const laneKey = `${lane}:${scopeKey}`;
    this.laneGeneration.set(laneKey, (this.laneGeneration.get(laneKey) ?? 0) + 1);
    const existing = this.activeRuns.get(laneKey);
    if (existing !== undefined) {
      this.activeRuns.delete(laneKey);
      existing.controller.abort();
      this.unsubscribeRun(existing.id);
    }
  }

  tryFenceCompletion(lane: SignalLane, scopeKey: string, epoch: number, generation: number): boolean {
    const laneKey = `${lane}:${scopeKey}`;
    const active = this.activeRuns.get(laneKey);
    if (epoch !== this.audioEpoch || generation !== (this.laneGeneration.get(laneKey) ?? 0) || active === undefined || active.controller.signal.aborted) {
      this.fencedDropCount += 1;
      return false;
    }
    return true;
  }

  async schedule(params: {
    lane: SignalLane;
    scope: RangeUs;
    scopeKey?: string;
    withReadTracking: <T>(fn: (reader: TrackedReader) => T) => { result: T; stamp: ReadStamp };
    getConstraints: () => readonly ConstraintIR[];
  }): Promise<LaneRunResult> {
    const scopeKey = params.scopeKey ?? `${params.scope.startUs}-${params.scope.endUs}`;
    const laneKey = `${params.lane}:${scopeKey}`;
    this.cancelLane(params.lane, scopeKey);

    const generation = this.laneGeneration.get(laneKey) ?? 1;
    const runEpoch = this.audioEpoch;
    const run: ActiveLaneRun = { id: this.nextRunId++, lane: params.lane, scopeKey, audioEpoch: runEpoch, generation, controller: new AbortController() };
    this.activeRuns.set(laneKey, run);

    const mergedLayers: Partial<Record<LayerName, Revision>> = {};
    const mergedEntities: Record<string, Revision> = {};
    const outputs: Partial<Record<DagNodeId, unknown>> = {};
    const nodePromises = new Map<DagNodeId, Promise<unknown>>();
    const allowed = new Set<DagNodeId>(LANE_TARGETS[params.lane]);

    const resolveDagNode = (nodeId: DagNodeId): Promise<unknown> => {
      const existing = nodePromises.get(nodeId);
      if (existing !== undefined) return existing;
      const p = (async () => {
        const activeDeps = NODE_DEPS[nodeId].filter((d) => allowed.has(d) || d === "evidence");
        if (activeDeps.length > 0) {
          await Promise.all(activeDeps.map((d) => resolveDagNode(d)));
        }
        if (run.controller.signal.aborted || runEpoch !== this.audioEpoch) throw abortError();
        const val = await this.acquireNode(nodeId, run, params, outputs as Partial<SpecialistNodeOutputs>, mergedLayers, mergedEntities);
        outputs[nodeId] = val;
        return val;
      })();
      nodePromises.set(nodeId, p);
      return p;
    };

    try {
      await Promise.all(LANE_TARGETS[params.lane].map((n) => resolveDagNode(n)));
      const stamp: ReadStamp = { audioEpoch: runEpoch, layers: mergedLayers, entities: mergedEntities };
      if (!this.tryFenceCompletion(params.lane, scopeKey, runEpoch, generation)) {
        return { lane: params.lane, scopeKey, audioEpoch: runEpoch, generation, cancelled: false, fencedOff: true, outputs: {}, readStamp: stamp };
      }
      this.activeRuns.delete(laneKey);
      const typed = outputs as Partial<SpecialistNodeOutputs>;
      this.onPublish?.(params.lane, runEpoch, generation, typed, stamp);
      return { lane: params.lane, scopeKey, audioEpoch: runEpoch, generation, cancelled: false, fencedOff: false, outputs: typed, readStamp: stamp };
    } catch {
      this.unsubscribeRun(run.id);
      if (this.activeRuns.get(laneKey)?.id === run.id) this.activeRuns.delete(laneKey);
      return { lane: params.lane, scopeKey, audioEpoch: runEpoch, generation, cancelled: true, fencedOff: false, outputs: {}, readStamp: { audioEpoch: runEpoch, layers: {}, entities: {} } };
    }
  }

  private makeCacheKey(nodeId: DagNodeId, inputKey: string): string {
    return nodeId === "evidence" ? `evidence:${this.audioEpoch}:${this.audioHash}` : `${nodeId}:${this.audioEpoch}:${inputKey}`;
  }

  private unsubscribeRun(runId: number): void {
    for (const [key, task] of this.inFlightTasks) {
      if (task.subscribers.delete(runId) && task.subscribers.size === 0) {
        this.inFlightTasks.delete(key);
        task.controller.abort();
      }
    }
  }

  private async acquireNode<N extends DagNodeId>(
    nodeId: N, run: ActiveLaneRun,
    params: { lane: SignalLane; scope: RangeUs; scopeKey?: string; withReadTracking: <T>(fn: (r: TrackedReader) => T) => { result: T; stamp: ReadStamp }; getConstraints: () => readonly ConstraintIR[] },
    upstream: Partial<SpecialistNodeOutputs>,
    mergedLayers: Partial<Record<LayerName, Revision>>,
    mergedEntities: Record<string, Revision>,
  ): Promise<SpecialistNodeOutputs[N]> {
    const inputKey = nodeId === "evidence" ? "default" : (params.scopeKey ?? `${params.scope.startUs}-${params.scope.endUs}`);
    const cacheKey = this.makeCacheKey(nodeId, inputKey);
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined && cached.epoch === run.audioEpoch) return cached.value as SpecialistNodeOutputs[N];

    let shared = this.inFlightTasks.get(cacheKey) as SharedInFlightTask<N> | undefined;
    if (shared === undefined) {
      const taskController = new AbortController();
      const subscribers = new Set<number>([run.id]);
      const promise = (async (): Promise<SpecialistNodeOutputs[N]> => {
        const tracked = params.withReadTracking((reader) => {
          const handler = this.handlers[nodeId] as SpecialistHandler<N> | undefined;
          const ctx: NodeExecutionContext<N> = {
            nodeId, lane: run.lane, scope: params.scope, audioHash: this.audioHash,
            audioEpoch: run.audioEpoch, signal: taskController.signal, reader, constraints: params.getConstraints(), upstream,
          };
          return handler !== undefined ? handler(ctx) : this.defaultOutput(ctx);
        });
        for (const [k, v] of Object.entries(tracked.stamp.layers)) if (v !== undefined) mergedLayers[k as LayerName] = v;
        for (const [k, v] of Object.entries(tracked.stamp.entities)) mergedEntities[k] = v;
        const resolved = await tracked.result;
        if (taskController.signal.aborted || run.audioEpoch !== this.audioEpoch) throw abortError();
        this.cache.set(cacheKey, { epoch: run.audioEpoch, value: resolved });
        this.inFlightTasks.delete(cacheKey);
        return resolved;
      })();
      shared = { nodeId, cacheKey, audioEpoch: run.audioEpoch, controller: taskController, subscribers, promise };
      this.inFlightTasks.set(cacheKey, shared);
    } else {
      shared.subscribers.add(run.id);
    }

    return await new Promise<SpecialistNodeOutputs[N]>((resolve, reject) => {
      if (run.controller.signal.aborted) { this.unsubscribeRun(run.id); reject(abortError()); return; }
      const onAbort = (): void => { this.unsubscribeRun(run.id); reject(abortError()); };
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (val) => (run.controller.signal.removeEventListener("abort", onAbort), resolve(val)),
        (err) => (run.controller.signal.removeEventListener("abort", onAbort), reject(err)),
      );
    });
  }

  private defaultOutput<N extends DagNodeId>(ctx: NodeExecutionContext<N>): SpecialistNodeOutputs[N] {
    if (ctx.nodeId === "evidence") return { audioHash: ctx.audioHash, durationUs: ctx.reader.audio()?.durationUs ?? (0 as Us), frameCount: 1 } as unknown as SpecialistNodeOutputs[N];
    if (ctx.nodeId === "landmarks") {
      const anchors: SoundAnchor[] = ctx.reader.soundsInRange(ctx.scope).flatMap((s) => s.anchors);
      return anchors.map((a) => ({ role: a.role, atUs: a.atUs, confidence: a.confidence ?? 1 })) as unknown as SpecialistNodeOutputs[N];
    }
    return [] as unknown as SpecialistNodeOutputs[N];
  }
}

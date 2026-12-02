// Device and session controllers for the movement-intelligence screens. Framework-free: screens subscribe with
// useSyncExternalStore; snapshots are immutable objects replaced at most ~10 times per second.

import { useSyncExternalStore } from 'react';
import { Calibrator, type CalibrationResult } from '../../core/pipeline';
import { BleDevice } from '../../devices/BleDevice';
import { SerialDevice } from '../../devices/SerialDevice';
import { emptyStatus, type DeviceKind, type DeviceStatus, type NeuroMoveDevice, type Placement, type RawFrame, type Side } from '../../devices/types';
import { MovementIntelligenceEngine, type EngineEvent, type EngineSnapshot } from '../../intelligence/engine/engine';
import { FeatureExtractor, extractFeatures, type FeatureStream } from '../../intelligence/signal/features';
import { recordingHealth, type HealthReport } from '../../intelligence/signal/health';
import { segmentDemonstration, type DemoSegmentation } from '../../intelligence/segmentation/demo';
import { buildReference, type ReferenceModel } from '../../intelligence/reference/build';
import { describeExercise, type ExerciseDescription } from '../../intelligence/reference/describe';
import { prototypeKit } from '../../intelligence/sim/choreography';
import { ChoreographyDevice } from '../../intelligence/sim/device';
import type { LibraryExercise } from '../../intelligence/recognition/recognizer';
import type { ChallengeLimits } from '../../intelligence/coach/coach';
import { gameProgress, gameReducer, initialGame, type GameSpec, type GameState } from '../../intelligence/games/spec';

export type SourceKind = Extract<DeviceKind, 'simulator' | 'usb' | 'ble'>;

export function createDevice(kind: SourceKind, side: Side): NeuroMoveDevice {
  if (kind === 'usb') return new SerialDevice();
  if (kind === 'ble') return new BleDevice();
  return new ChoreographyDevice(side);
}

abstract class Subscribable<S> {
  private readonly listeners = new Set<() => void>();
  protected snap: S;
  private pending = false;
  constructor(initial: S) {
    this.snap = initial;
  }
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): S => this.snap;
  protected publish(next: S, immediate = false): void {
    this.snap = next;
    if (immediate) {
      for (const cb of this.listeners) cb();
      return;
    }
    if (this.pending) return;
    this.pending = true;
    setTimeout(() => {
      this.pending = false;
      for (const cb of this.listeners) cb();
    }, 100);
  }
}

export function useControllerSnapshot<S>(c: { subscribe: (cb: () => void) => () => void; getSnapshot: () => S }): S {
  return useSyncExternalStore(c.subscribe, c.getSnapshot, c.getSnapshot);
}

// ── Device ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface DeviceSnap {
  status: DeviceStatus;
  simulated: boolean;
}

export class DeviceLink extends Subscribable<DeviceSnap> {
  readonly device: NeuroMoveDevice;
  private readonly unsubs: (() => void)[] = [];
  constructor(
    readonly kind: SourceKind,
    readonly side: Side,
  ) {
    super({ status: emptyStatus(), simulated: kind === 'simulator' });
    this.device = createDevice(kind, side);
    this.unsubs.push(
      this.device.onStatus((s) => {
        this.publish({ status: s, simulated: this.snap.simulated || !!s.info?.simulated }, true);
        if (s.phase === 'connected') void this.device.start();
      }),
    );
  }
  get choreography(): ChoreographyDevice | null {
    return this.device instanceof ChoreographyDevice ? this.device : null;
  }
  get rateHz(): number {
    return this.device.getStatus().info?.rateHz ?? 100;
  }
  get placements(): Placement[] {
    return this.device.getStatus().info?.placements ?? prototypeKit(this.side);
  }
  async connect(): Promise<void> {
    try {
      await this.device.connect();
    } catch {
      this.publish({ ...this.snap, status: { ...this.device.getStatus(), phase: 'error', error: { code: 'unknown', message: '' } } }, true);
    }
  }
  async dispose(): Promise<void> {
    for (const u of this.unsubs) u();
    await this.device.stop().catch(() => undefined);
    await this.device.disconnect().catch(() => undefined);
  }
}

// ── Teaching ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface TeachResult {
  features: FeatureStream;
  segmentation: DemoSegmentation;
  model: ReferenceModel | null;
  description: ExerciseDescription | null;
  health: HealthReport;
  frames: RawFrame[];
  calibration: CalibrationResult;
  rateHz: number;
  placements: Placement[];
}

export interface TeachSnap {
  stage: 'idle' | 'calibrating' | 'recording' | 'analyzing' | 'done' | 'failed';
  calibrationProgress: number;
  moved: boolean;
  seconds: number;
  /** Recent inclination of each placement for the live trace, ° (last ~10 s at 25 Hz). */
  trace: { t: number[]; series: Partial<Record<Placement, number[]>> };
  result: TeachResult | null;
  error: string | null;
}

export class TeachRecorder extends Subscribable<TeachSnap> {
  private calibrator = new Calibrator(3);
  private calibration: CalibrationResult | null = null;
  private frames: RawFrame[] = [];
  private fx: FeatureExtractor | null = null;
  private unsub: (() => void) | null = null;

  constructor(private readonly link: DeviceLink) {
    super({ stage: 'idle', calibrationProgress: 0, moved: false, seconds: 0, trace: { t: [], series: {} }, result: null, error: null });
  }

  begin(): void {
    this.calibrator = new Calibrator(3);
    this.calibration = null;
    this.frames = [];
    this.fx = null;
    this.unsub?.();
    this.unsub = this.link.device.onData((f) => this.onData(f));
    this.publish({ ...this.snap, stage: 'calibrating', calibrationProgress: 0, moved: false, seconds: 0, result: null, error: null, trace: { t: [], series: {} } }, true);
  }

  private onData(frames: readonly RawFrame[]): void {
    if (this.snap.stage === 'calibrating') {
      for (const f of frames) {
        const st = this.calibrator.push(f);
        if (st === 'moved') {
          this.calibrator = new Calibrator(3);
          this.publish({ ...this.snap, moved: true, calibrationProgress: 0 });
          return;
        }
        if (st === 'done') {
          this.calibration = this.calibrator.result();
          this.fx = new FeatureExtractor({ rateHz: this.link.rateHz, calibration: this.calibration });
          this.publish({ ...this.snap, stage: 'recording', calibrationProgress: 1, moved: false }, true);
          return;
        }
      }
      this.publish({ ...this.snap, calibrationProgress: this.calibrator.progress });
      return;
    }
    if (this.snap.stage !== 'recording' || !this.fx) return;
    this.frames.push(...frames);
    const rows = this.fx.push(frames);
    if (rows.length === 0) return;
    const t = [...this.snap.trace.t];
    const series: Partial<Record<Placement, number[]>> = {};
    for (const p of this.fx.layout.placements) series[p] = [...(this.snap.trace.series[p] ?? [])];
    for (const r of rows) {
      t.push(r.t);
      for (const p of this.fx.layout.placements) (series[p] as number[]).push(r.x[this.fx.channelIndex(`${p}.elev`)] as number);
    }
    const keep = 250;
    const cut = Math.max(0, t.length - keep);
    for (const p of Object.keys(series) as Placement[]) series[p] = (series[p] as number[]).slice(cut);
    const first = this.frames[0];
    this.publish({ ...this.snap, seconds: first ? (frames.at(-1) as RawFrame).t - first.t : 0, trace: { t: t.slice(cut), series } });
  }

  /** Stop recording and analyse offline (same algorithms as the engine). */
  finish(): void {
    this.unsub?.();
    this.unsub = null;
    if (!this.calibration || this.frames.length < 100) {
      this.publish({ ...this.snap, stage: 'failed', error: 'too_short' }, true);
      return;
    }
    this.publish({ ...this.snap, stage: 'analyzing' }, true);
    const calibration = this.calibration;
    const frames = this.frames;
    setTimeout(() => {
      try {
        const rateHz = this.link.rateHz;
        const placements = Object.keys(calibration.up) as Placement[];
        const features = extractFeatures(frames, { rateHz, calibration });
        const segmentation = segmentDemonstration(features);
        const health = recordingHealth(frames, rateHz, placements, calibration);
        const model = buildReference(features, segmentation, health);
        const description = model ? describeExercise(model, this.link.side) : null;
        this.publish({ ...this.snap, stage: 'done', result: { features, segmentation, model, description, health, frames, calibration, rateHz, placements } }, true);
      } catch (e) {
        this.publish({ ...this.snap, stage: 'failed', error: e instanceof Error ? e.message : String(e) }, true);
      }
    }, 30);
  }

  dispose(): void {
    this.unsub?.();
  }
}

// ── Live intelligence session ──────────────────────────────────────────────────────────────────────────────────────

export interface LiveSnap {
  engine: EngineSnapshot | null;
  events: EngineEvent[];
  game: GameState | null;
  gameExercise: string | null;
  started: string | null;
}

export class LiveSession extends Subscribable<LiveSnap> {
  readonly engine: MovementIntelligenceEngine;
  private unsub: (() => void) | null = null;
  private games = new Map<string, GameState>();
  private lastT = 0;

  constructor(
    private readonly link: DeviceLink,
    library: readonly LibraryExercise[],
    limits: ReadonlyMap<string, Partial<ChallengeLimits>>,
    private readonly gameSpecs: ReadonlyMap<string, GameSpec>,
  ) {
    super({ engine: null, events: [], game: null, gameExercise: null, started: null });
    this.engine = new MovementIntelligenceEngine({ rateHz: link.rateHz, expectedPlacements: link.placements, library, limits });
  }

  start(): void {
    this.unsub?.();
    this.unsub = this.link.device.onData((f) => this.onData(f));
    this.publish({ ...this.snap, started: new Date().toISOString(), engine: this.engine.snapshot() }, true);
  }

  private onData(frames: readonly RawFrame[]): void {
    const evs = this.engine.push(frames);
    const snap = this.engine.snapshot();
    let events = this.snap.events;
    if (evs.length) events = [...events, ...evs].slice(-200);
    // Games: display progress for the current exercise, rewards from validated repetitions only
    const cur = snap.currentExercise;
    const spec = cur ? this.gameSpecs.get(cur) : undefined;
    let game = this.snap.game;
    let gameExercise = this.snap.gameExercise;
    if (spec && cur) {
      let g = this.games.get(cur) ?? initialGame(spec);
      const target = snap.coach.find((c) => c.exerciseId === cur)?.target ?? spec.target;
      const dt = Math.max(0, snap.t - this.lastT);
      g = gameReducer(g, { kind: 'progress', value: gameProgress(spec, snap.excursion, target), dt: Math.min(0.5, dt), t: snap.t });
      for (const e of evs) if (e.kind === 'repetition' && e.rep.exerciseId === cur) g = gameReducer(g, { kind: 'repetition', success: !!e.rep.success, counted: e.rep.counted, t: e.t });
      this.games.set(cur, g);
      game = g;
      gameExercise = cur;
    }
    this.lastT = snap.t;
    this.publish({ ...this.snap, engine: snap, events, game, gameExercise });
  }

  recalibrate(): void {
    this.engine.recalibrate();
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    this.engine.stop();
    this.publish({ ...this.snap, engine: this.engine.snapshot() }, true);
  }

  dispose(): void {
    this.unsub?.();
  }
}

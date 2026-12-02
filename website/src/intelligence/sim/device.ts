// Simulated three-sensor kit that performs movements ON COMMAND — for teaching exercises and running intelligence
// sessions without hardware (demo workspace, development). Implements the same NeuroMoveDevice interface as the USB and
// Bluetooth kits, streams raw int16 frames at 100 Hz from the verified body + MPU-6050 models, and declares itself
// `simulated: true` in its passport, so everything recorded from it is labelled simulated.

import { createRng } from '../../lib/random';
import { ImuSimulator } from '../../simulation/imuModel';
import { restingPose, type Pose } from '../../simulation/kinematics';
import { emptyStatus, type DeviceStatus, type NeuroMoveDevice, type Placement, type RawFrame, type Side, type Unsubscribe } from '../../devices/types';
import { prototypeKit, ScriptedPerformer, type PerformanceStyle, type ScriptItem } from './choreography';

const TICK_MS = 40;

export class ChoreographyDevice implements NeuroMoveDevice {
  readonly kind = 'simulator' as const;
  readonly placements: Placement[];
  private status: DeviceStatus = emptyStatus();
  private readonly statusL = new Set<(s: DeviceStatus) => void>();
  private readonly dataL = new Set<(f: readonly RawFrame[]) => void>();
  private readonly imu: ImuSimulator;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private wallZero = 0;
  private performer: { p: ScriptedPerformer; t0: number } | null = null;
  private readonly phase: number;
  private gen = 0;

  constructor(
    readonly side: Side = 'right',
    seed = (Date.now() ^ 0x51f3) >>> 0,
    private readonly rate = 100,
  ) {
    this.placements = prototypeKit(side);
    this.imu = new ImuSimulator(seed, rate);
    this.phase = createRng(seed).range(0, 6.28);
  }

  /** Current device time, s. */
  get time(): number {
    return this.seq / this.rate;
  }

  /** True while a commanded movement sequence is being performed. */
  get busy(): boolean {
    return !!this.performer && this.time - this.performer.t0 < this.performer.p.duration;
  }

  /** Perform movements starting now (replaces anything still running). */
  perform(movement: string, reps: number, opts: { restBetween?: number; style?: Partial<PerformanceStyle> } = {}): number {
    const items: ScriptItem[] = [{ movement, reps, side: this.side, restBetween: opts.restBetween ?? 1, style: opts.style }];
    const p = new ScriptedPerformer(items, (this.seq * 7919) >>> 0, { leadIn: 0.4, tail: 0.5, restBetweenItems: 0.5, noSway: true });
    this.performer = { p, t0: this.time };
    return p.duration;
  }

  private poseAt(t: number): Pose {
    let pose: Pose | null = null;
    if (this.performer) {
      const u = t - this.performer.t0;
      if (u <= this.performer.p.duration) pose = this.performer.p.poseAt(u);
      else this.performer = null;
    }
    pose ??= restingPose();
    // One continuous postural sway, whether resting or performing (no jump when a performance starts)
    pose.trunkPitch += 0.6 * Math.sin(0.9 * t + this.phase);
    pose.trunkRoll += 0.36 * Math.sin(0.55 * t + 2 * this.phase);
    return pose;
  }

  async connect(): Promise<void> {
    const g = ++this.gen;
    this.set({ ...emptyStatus(), phase: 'connecting' });
    await new Promise((r) => setTimeout(r, 400));
    if (g !== this.gen) return;
    this.set({
      ...this.status,
      phase: 'connected',
      info: { id: 'NM-SIM-3', name: 'NeuroMove 3-sensor kit · simulator', kind: 'simulator', firmware: 'sim-choreo-1', format: 'imu-csv v1', rateHz: this.rate, accRangeG: 4, gyroRangeDps: 1000, placements: [...this.placements], simulated: true },
      sensors: this.placements.map((p) => ({ placement: p, online: true, battery: 90, lowBattery: false, link: 1 })),
    });
  }

  async disconnect(): Promise<void> {
    this.gen += 1;
    await this.stop();
    this.set(emptyStatus());
  }

  async start(): Promise<void> {
    if (this.status.phase !== 'connected') return;
    this.wallZero = performance.now() - (this.seq / this.rate) * 1000;
    this.set({ ...this.status, phase: 'streaming' });
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.status.phase === 'streaming') this.set({ ...this.status, phase: 'connected' });
  }

  private tick(): void {
    const target = Math.floor(((performance.now() - this.wallZero) / 1000) * this.rate);
    // A background tab may have been throttled: skip ahead rather than flood
    if (target - this.seq > this.rate * 5) this.seq = target - this.rate;
    const frames: RawFrame[] = [];
    while (this.seq < target) {
      const f = this.imu.frame(this.poseAt(this.seq / this.rate), this.seq);
      const data: RawFrame['data'] = {};
      for (const p of this.placements) if (f.data[p]) data[p] = f.data[p];
      frames.push({ ...f, data });
      this.seq += 1;
    }
    if (frames.length) for (const cb of this.dataL) cb(frames);
    this.status = { ...this.status, received: this.status.received + frames.length };
  }

  getStatus(): DeviceStatus {
    return this.status;
  }

  onStatus(cb: (s: DeviceStatus) => void): Unsubscribe {
    this.statusL.add(cb);
    return () => this.statusL.delete(cb);
  }

  onData(cb: (f: readonly RawFrame[]) => void): Unsubscribe {
    this.dataL.add(cb);
    return () => this.dataL.delete(cb);
  }

  private set(s: DeviceStatus): void {
    this.status = s;
    for (const cb of this.statusL) cb(s);
  }
}

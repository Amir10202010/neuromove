// Automatic exercise understanding — a STRUCTURED description computed from the reference model, and child-friendly
// explanations generated from that structure with fixed templates in Kazakh, Russian and English.
//
// Nothing biomechanical is invented: every field is read from the model (ranges from the template, phases from its
// speed profile, axial rotation from integrated gyroscope twist). An external language model, if ever configured, may
// only rephrase the template output — never add content. Kazakh and Russian templates need review by a native-speaking
// rehabilitation professional before clinical use.

import type { Placement, Side } from '../../devices/types';
import type { Locale } from '../../data/models';
import type { ChannelId } from '../signal/features';
import type { PhaseKind, ReferenceModel } from './build';

export type Direction = 'forward' | 'sideways' | 'backward' | 'inward' | 'mixed';

export interface SegmentRole {
  placement: Placement;
  role: 'primary' | 'secondary' | 'stable';
  /** Largest inclination change, °. */
  range: number;
  direction: Direction | null;
  /** Rotation about the segment's long axis over the movement (integrated twist), °. */
  axialRotation: number;
}

export type MovementType = 'out_and_back' | 'with_hold' | 'multi_phase';

export type DescriptionLimitation =
  | 'heading_unobservable'
  | 'elbow_hinge_assumption'
  | 'forearm_direction_mixes_rotation'
  | 'no_trunk_sensor'
  | 'provisional_reference';

export interface ExerciseDescription {
  side: Side;
  movementType: MovementType;
  segments: SegmentRole[];
  elbow: { range: number; direction: 'bend' | 'straighten' | 'both' } | null;
  phases: PhaseKind[];
  typicalDuration: number;
  durationRange: [number, number];
  holdSeconds: number;
  excursion: number;
  /** Demonstration consistency (median leave-one-out δ). */
  variability: number;
  /** Placements without which the exercise is not observable. */
  requiredPlacements: Placement[];
  limitations: DescriptionLimitation[];
}

function dirOf(ant: number, lat: number): Direction {
  const a = (Math.atan2(lat, ant) * 180) / Math.PI;
  if (Math.abs(a) <= 30) return 'forward';
  if (Math.abs(a) >= 150) return 'backward';
  if (a >= 60 && a <= 120) return 'sideways';
  if (a <= -60 && a >= -120) return 'inward';
  return 'mixed';
}

export function describeExercise(model: ReferenceModel, side: Side): ExerciseDescription {
  const n = model.template.length;
  const idx = (c: ChannelId) => model.shapeChannels.indexOf(c);
  const s0 = model.template[0] as number[];
  let far = 0;
  let best = -1;
  model.template.forEach((f, i) => {
    const d = Math.hypot(...f.map((v, k) => v - (s0[k] as number)));
    if (d > best) {
      best = d;
      far = i;
    }
  });
  const profIdx = (c: ChannelId) => model.channels.indexOf(c);
  const segments: SegmentRole[] = model.placements.map((p) => {
    const ia = idx(`${p}.ant`);
    const il = idx(`${p}.lat`);
    const range = Math.hypot(model.channelRange[`${p}.ant`] ?? 0, model.channelRange[`${p}.lat`] ?? 0);
    const fa = ia >= 0 ? ((model.template[far] as number[])[ia] as number) - (s0[ia] as number) : 0;
    const fl = il >= 0 ? ((model.template[far] as number[])[il] as number) - (s0[il] as number) : 0;
    // Axial rotation: cumulative integral of the mean twist rate along the template, range of that curve
    const it = profIdx(`${p}.twist`);
    let acc = 0;
    let lo = 0;
    let hi = 0;
    if (it >= 0)
      for (const row of model.profile.mean) {
        const v = row[it] as number;
        if (Number.isFinite(v)) acc += v / model.rateHz;
        lo = Math.min(lo, acc);
        hi = Math.max(hi, acc);
      }
    return { placement: p, role: 'stable' as SegmentRole['role'], range, direction: Math.hypot(fa, fl) >= 10 ? dirOf(fa, fl) : null, axialRotation: hi - lo };
  });
  const ranked = [...segments].sort((a, b) => b.range + 0.5 * b.axialRotation - (a.range + 0.5 * a.axialRotation));
  ranked.forEach((s, i) => {
    const score = s.range + 0.5 * s.axialRotation;
    s.role = i === 0 && score >= 10 ? 'primary' : score >= 10 ? 'secondary' : 'stable';
  });
  const ie = model.shapeChannels.findIndex((c) => c.endsWith('.flex'));
  let elbow: ExerciseDescription['elbow'] = null;
  if (ie >= 0) {
    const vals = model.template.map((f) => f[ie] as number);
    const range = Math.max(...vals) - Math.min(...vals);
    const atFar = (vals[far] as number) - (vals[0] as number);
    // The hinge-model estimate reads up to ~20° with a straight arm raised high (core/pipeline.ts elbowFlexion), so the
    // elbow is described as moving only beyond that band
    if (range >= 25) elbow = { range, direction: Math.abs(atFar) < 0.3 * range ? 'both' : atFar > 0 ? 'bend' : 'straighten' };
  }
  const moves = model.phases.filter((p) => p.kind !== 'hold').length;
  const holdFrac = model.phases.filter((p) => p.kind === 'hold').reduce((s, p) => s + (p.to - p.from), 0);
  const holdSeconds = holdFrac * model.duration.median;
  const movementType: MovementType = moves > 2 ? 'multi_phase' : holdSeconds >= 0.25 ? 'with_hold' : 'out_and_back';
  const limitations: DescriptionLimitation[] = ['heading_unobservable'];
  if (elbow) limitations.push('elbow_hinge_assumption');
  if (segments.some((s) => s.placement.startsWith('fore') && s.role !== 'stable')) limitations.push('forearm_direction_mixes_rotation');
  if (!model.placements.includes('trunk')) limitations.push('no_trunk_sensor');
  if (model.quality.status === 'provisional') limitations.push('provisional_reference');
  void n;
  return {
    side,
    movementType,
    segments,
    elbow,
    phases: model.phases.map((p) => p.kind),
    typicalDuration: model.duration.median,
    durationRange: [model.duration.min, model.duration.max],
    holdSeconds,
    excursion: model.excursion.median,
    variability: model.variability.medianRel,
    requiredPlacements: [...new Set(model.activeChannels.map((c) => c.split('.')[0]).filter((p): p is Placement => !p!.startsWith('elbow')))],
    limitations,
  };
}

// ── Child-friendly explanation ─────────────────────────────────────────────────────────────────────────────────────

type Phrase = Record<Locale, string>;

const P = {
  armForward: { en: 'Lift your {side} arm forward', ru: 'Подними {side} руку вперёд', kk: '{side} қолыңды алға көтер' },
  armSide: { en: 'Lift your {side} arm out to the side', ru: 'Подними {side} руку в сторону', kk: '{side} қолыңды бүйірге көтер' },
  armBack: { en: 'Move your {side} arm back', ru: 'Отведи {side} руку назад', kk: '{side} қолыңды артқа апар' },
  armMixed: { en: 'Move your {side} arm the way we practised', ru: 'Подвигай {side} рукой, как мы учились', kk: '{side} қолыңды үйренгендей қозғалт' },
  bend: { en: 'bend your elbow', ru: 'согни руку в локте', kk: 'қолыңды шынтақтан бүк' },
  straighten: { en: 'straighten your arm', ru: 'выпрями руку', kk: 'қолыңды түзет' },
  turn: { en: 'turn your palm up and down', ru: 'поверни ладонь вверх и вниз', kk: 'алақаныңды жоғары-төмен бұр' },
  lean: { en: 'Lean forward a little', ru: 'Немного наклонись вперёд', kk: 'Сәл алға еңкей' },
  hold: { en: 'hold it for a moment', ru: 'задержи на секунду', kk: 'бір сәт ұстап тұр' },
  back: { en: 'then slowly come back', ru: 'потом медленно вернись', kk: 'сосын баяу қайт' },
  and: { en: ', ', ru: ', ', kk: ', ' },
  steady: { en: 'Keep your back straight.', ru: 'Спина ровная.', kk: 'Арқаң тік болсын.' },
  sideR: { en: 'right', ru: 'правую', kk: 'Оң' },
  sideL: { en: 'left', ru: 'левую', kk: 'Сол' },
} satisfies Record<string, Phrase>;

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** One or two short sentences for the child, from the structured description only. */
export function childExplanation(d: ExerciseDescription, locale: Locale): string {
  const side = (d.side === 'right' ? P.sideR : P.sideL)[locale];
  const parts: string[] = [];
  const primary = d.segments.find((s) => s.role === 'primary');
  const upper = d.segments.find((s) => s.placement.startsWith('upper') && s.role !== 'stable');
  const fore = d.segments.find((s) => s.placement.startsWith('fore'));
  const trunkOnly = primary?.placement === 'trunk';
  if (trunkOnly) parts.push(P.lean[locale]);
  else if (upper && upper.direction) {
    const key = upper.direction === 'forward' ? 'armForward' : upper.direction === 'sideways' ? 'armSide' : upper.direction === 'backward' ? 'armBack' : 'armMixed';
    parts.push(P[key][locale].replace('{side}', side));
  }
  if (d.elbow && d.elbow.direction !== 'both') parts.push(P[d.elbow.direction === 'bend' ? 'bend' : 'straighten'][locale]);
  if (fore && fore.axialRotation >= 60 && (!upper || upper.range < 30)) parts.push(P.turn[locale]);
  if (parts.length === 0) parts.push(P.armMixed[locale].replace('{side}', side));
  if (d.holdSeconds >= 0.25) parts.push(P.hold[locale]);
  parts.push(P.back[locale]);
  let text = cap(parts.join(P.and[locale])) + '.';
  const trunk = d.segments.find((s) => s.placement === 'trunk');
  if (!trunkOnly && trunk && trunk.role === 'stable') text += ' ' + P.steady[locale];
  return text.replace(/\s+/g, ' ');
}

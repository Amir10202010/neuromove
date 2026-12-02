// Shared pieces of the movement-intelligence screens: translation hook (English text is the key, like the rest of the
// app), labels for analytical codes, the child-facing feedback messages, the actor and small UI atoms.

import { useMemo, type ReactNode } from 'react';
import type { Locale } from '../../data/models';
import { useAppStore } from '../../state/appStore';
import type { FeedbackKey } from '../../intelligence/coach/coach';
import { KK, RU } from './i18n';

export type IT = (key: string, params?: Record<string, string | number>) => string;

function interpolate(s: string, params?: Record<string, string | number>): string {
  return params ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m)) : s;
}

export function translateI(locale: Locale, key: string, params?: Record<string, string | number>): string {
  const s = locale === 'en' ? key : locale === 'kk' ? (KK[key] ?? RU[key] ?? key) : (RU[key] ?? key);
  return interpolate(s, params);
}

export function useIT(): { t: IT; locale: Locale } {
  const locale = useAppStore((s) => s.settings.locale);
  return useMemo(() => ({ t: (k, p) => translateI(locale, k, p), locale }), [locale]);
}

export function useActorName(): string {
  const ws = useAppStore((s) => s.settings.workspace);
  const profile = useAppStore((s) => s.profile);
  const locale = useAppStore((s) => s.settings.locale);
  return ws === 'demo' ? translateI(locale, 'Demo clinician') : profile?.name || translateI(locale, 'Professional');
}

/** Child-facing feedback, complete in all three languages (short, positive, one instruction). */
export const FEEDBACK: Record<FeedbackKey, Record<Locale, string>> = {
  take_break: { en: 'Let’s take a short break.', ru: 'Давай немного отдохнём.', kk: 'Аздап демалайық.' },
  check_sensors: { en: 'Grown-up: please check the sensors.', ru: 'Взрослому: проверьте датчики.', kk: 'Ересекке: датчиктерді тексеріңіз.' },
  keep_trunk_steady: { en: 'Keep your upper body steady.', ru: 'Держи спину ровно.', kk: 'Денеңді тік ұста.' },
  a_little_higher: { en: 'A little higher!', ru: 'Ещё чуть-чуть выше!', kk: 'Сәл жоғарырақ!' },
  move_slower: { en: 'Move more slowly.', ru: 'Двигайся медленнее.', kk: 'Баяуырақ қозғал.' },
  one_smooth_motion: { en: 'Try one smooth movement.', ru: 'Попробуй одним плавным движением.', kk: 'Бір жайлы қимылмен жасап көр.' },
  great_same_again: { en: 'Great, try the same movement again.', ru: 'Отлично, ещё раз так же!', kk: 'Керемет, тағы солай жаса!' },
  thats_it: { en: 'That’s it!', ru: 'Вот так!', kk: 'Міне, солай!' },
  level_up: { en: 'Great! Let’s reach a little further.', ru: 'Здорово! Попробуем чуть дальше.', kk: 'Тамаша! Сәл алысырақ созайық.' },
  level_down: { en: 'Let’s make it a little easier.', ru: 'Сделаем чуть легче.', kk: 'Сәл жеңілдетейік.' },
  do_practised_exercise: { en: 'Let’s do the exercise we practised.', ru: 'Давай сделаем упражнение, которое учили.', kk: 'Үйренген жаттығуды жасайық.' },
};

/** English wording of analytical codes; translated through the same dictionaries. */
export const CODE_EN: Record<string, string> = {
  // deviations
  'dev.insufficient_observability': 'Data not good enough to judge',
  'dev.incomplete': 'Incomplete repetition',
  'dev.reduced_amplitude': 'Smaller range than demonstrated',
  'dev.too_fast': 'Faster than demonstrated',
  'dev.too_slow': 'Slower than demonstrated',
  'dev.irregular': 'Less smooth (more stops)',
  'dev.trunk_compensation': 'Possible trunk compensation',
  'dev.unstable': 'Unsteady (high-frequency wobble)',
  'dev.pattern_deviation': 'Pattern differs from the demonstration',
  // reference issues
  'ref.too_few_repetitions': 'Fewer than 3 usable repetitions',
  'ref.movement_too_small': 'Movement too small for these sensors',
  'ref.inconsistent_repetitions': 'Repetitions differ too much from each other',
  'ref.somewhat_inconsistent': 'Repetitions are somewhat inconsistent',
  'ref.outlier_excluded': 'One unusual repetition was excluded',
  'ref.tempo_inconsistent': 'Tempo varied a lot between repetitions',
  'ref.segmentation_uncertain': 'Repetition boundaries are uncertain',
  'ref.sensor_unusable': 'A sensor was not delivering usable data',
  'ref.sensor_quality_reduced': 'Sensor quality was reduced',
  'ref.unstable_reference': 'The reference changes depending on which repetitions are used',
  'ref.missing_channels': 'Some repetitions had missing sensor data',
  // segmentation notes
  'seg.no_movement': 'No movement found',
  'seg.continuous_without_pause': 'Continuous repetitions without pauses',
  'seg.start_posture_ambiguous': 'Start posture could not be identified',
  'seg.alternating_merged': 'Two-part movement: halves joined into repetitions',
  'seg.positioning_detected': 'A positioning movement before the exercise was detected',
  'seg.excluded_small': 'Very small movements were excluded',
  'seg.excluded_duration': 'Too short or too long movements were excluded',
  'seg.few_repetitions': 'Too few repetitions',
  // health
  'health.offline': 'offline',
  'health.low_rate': 'low sample rate',
  'health.gaps': 'gaps',
  'health.saturation': 'saturation',
  'health.stuck': 'frozen values',
  'health.acc_scale': 'accelerometer scale',
  'health.orientation_inconsistent': 'orientation drift or slipping strap',
  'health.mount_misaligned': 'not along the segment',
  'health.mount_inverted': 'upside down',
  // phases
  'phase.outbound': 'Outward',
  'phase.hold': 'Hold',
  'phase.transition': 'Transition',
  'phase.return': 'Return',
  // recognition
  'rec.recognized': 'Recognised',
  'rec.ambiguous': 'Ambiguous',
  'rec.unknown': 'Unknown movement',
  'rec.insufficient': 'Not enough evidence',
  'gate.scale': 'size far outside the demonstrated range',
  'gate.start_posture': 'different start posture',
  'gate.end_posture': 'did not finish like the demonstration',
  'gate.extra_movement': 'moves a joint the exercise keeps still',
  'gate.duration': 'duration outside the demonstrated range',
  'gate.unobservable': 'needed sensors missing',
  // fatigue
  'fatigue.insufficient_data': 'Not enough repetitions yet',
  'fatigue.stable': 'Stable',
  'fatigue.watch': 'One indicator to watch',
  'fatigue.possible_fatigue': 'Possible fatigue-related trend',
  'fatigue.measurement_degradation': 'Signal got worse (not the child)',
  'ind.amplitude_decline': 'range decreasing',
  'ind.duration_increase': 'getting slower',
  'ind.smoothness_decline': 'less smooth',
  'ind.trunk_increase': 'more trunk movement',
  'ind.variability_increase': 'more variable',
  // reference status
  'status.accepted': 'Accepted',
  'status.provisional': 'Provisional',
  'status.rejected': 'Not usable',
  // placements
  'place.trunk': 'Chest',
  'place.upper_l': 'Left upper arm',
  'place.upper_r': 'Right upper arm',
  'place.fore_l': 'Left forearm',
  'place.fore_r': 'Right forearm',
  // description limitations
  'lim.heading_unobservable': 'Turning about the vertical axis is not measured (no magnetometer)',
  'lim.elbow_hinge_assumption': 'Elbow angle is estimated with a hinge-joint model',
  'lim.forearm_direction_mixes_rotation': 'Forearm direction mixes swing and palm rotation',
  'lim.no_trunk_sensor': 'No chest sensor: trunk compensation is not observed',
  'lim.provisional_reference': 'Reference is provisional',
  // recommendations
  'reck.check_sensors': 'Check sensor placement',
  'reck.raise_start_target': 'Consider a higher starting target',
  'reck.lower_start_target': 'Consider a lower starting target',
  'reck.shorter_sets': 'Consider shorter sets or longer rests',
  'reck.rerecord_reference': 'Consider recording a new demonstration',
  'reck.clarify_exercises': 'Exercises are hard to tell apart',
  'reck.insufficient_evidence': 'Not enough evidence for a suggestion',
  // mechanics
  'game.balloon': 'Balloon to the stars',
  'game.lantern': 'Light the lantern',
  'game.garden': 'Grow the garden',
  // recommendation evidence, limitations, alternatives
  'ev.usable_sessions': 'usable sessions',
  'ev.signal_quality': 'signal quality',
  'ev.possible_fatigue': 'possible fatigue trend on',
  'ev.success_rate': 'share of repetitions reaching the target',
  'ev.fatigue': 'fatigue trend',
  'ev.amplitude_ratio': 'range vs demonstration',
  'ev.reference_status': 'reference status',
  'ev.ambiguous_share': 'share of ambiguous repetitions',
  'limit.needs_two_sessions': 'needs at least two sessions with usable data',
  'limit.quality_is_device_level': 'quality is judged per sensor, not per movement',
  'limit.includes_simulated_sessions': 'includes simulated sessions',
  'limit.fatigue_trend_not_diagnosis': 'a fatigue-related trend is not a diagnosis',
  'limit.success_is_relative_to_reference': 'success is relative to this child’s reference',
  'limit.not_a_measure_of_function': 'not a measure of everyday function',
  'limit.low_success_may_reflect_day_variation': 'low success may reflect a difficult day',
  'limit.new_reference_resets_comparability': 'a new reference makes later sessions not directly comparable with earlier ones',
  'limit.sensors_cannot_separate_similar_patterns': 'the sensors cannot separate very similar patterns',
  'why.measurements_from_poor_signal_would_mislead': 'measurements from a poor signal would mislead',
  'why.trend_is_within_session_so_volume_first': 'the trend appears within sessions, so volume comes first',
  'why.success_above_zone_in_consecutive_sessions': 'success stayed above the zone in consecutive sessions',
  'why.possible_fatigue_present': 'a possible fatigue trend is present',
  'why.reference_may_still_fit_shape': 'the reference may still describe the movement well',
  'why.target_is_capped_by_reference_size': 'the target cannot exceed the demonstrated size',
  'why.ambiguous_repetitions_get_no_corrections': 'ambiguous repetitions receive no corrections',
  'pred.insufficient_data': 'insufficient data (needs 4 sessions)',
  'pred.unvalidated': 'not yet validated (needs 6 sessions)',
  'pred.validated': 'validated on earlier sessions',
  'pred.naive_better': 'trend no better than “same as last time” — showing that instead',
  'conf.low': 'low',
  'conf.moderate': 'moderate',
  'conf.high': 'high',
  // coach decision reasons
  'reason.high_success': 'most recent repetitions reached the target',
  'reason.low_success': 'few recent repetitions reached the target',
  'reason.possible_fatigue': 'possible fatigue-related trend',
  'reason.at_limit': 'at the clinician limit',
  // device phases
  'device.idle': 'Not connected',
  'device.requesting': 'Choose the device…',
  'device.searching': 'Searching…',
  'device.connecting': 'Connecting…',
  'device.connected': 'Connected',
  'device.streaming': 'Streaming',
  'device.reconnecting': 'Reconnecting…',
  'device.error': 'Connection error',
  // directions
  'dir.forward': 'forward',
  'dir.sideways': 'to the side',
  'dir.backward': 'backward',
  'dir.inward': 'across the body',
  'dir.mixed': 'mixed direction',
  'elbow.bend': 'bends',
  'elbow.straighten': 'straightens',
  'elbow.both': 'bends and straightens',
  // similarity
  'sim.indistinguishable': 'practically indistinguishable',
  'sim.similar': 'similar',
  'sim.distinct': 'distinct',
};

export function useCode(): (code: string) => string {
  const { t } = useIT();
  return (code: string) => t(CODE_EN[code] ?? code);
}

/** Readable name of a feature channel: "Right upper arm · forward–back", "Elbow flexion (estimated)". */
export function channelLabel(c: string, code: (k: string) => string): string {
  const [p, k] = c.split('.') as [string, string];
  if (k === 'flex') return code('Elbow flexion (estimated)');
  return `${code(`place.${p}`)} · ${k === 'ant' ? code('forward–back') : k === 'lat' ? code('side') : k}`;
}

export function StatusBadge({ status }: { status: 'accepted' | 'provisional' | 'rejected' }) {
  const code = useCode();
  const cls = status === 'accepted' ? 'badge badge--good' : status === 'provisional' ? 'badge badge--warn' : 'badge badge--critical';
  return <span className={cls}>{code(`status.${status}`)}</span>;
}

export function SimBadge({ children }: { children?: ReactNode }) {
  const { t } = useIT();
  return <span className="badge badge--demo">{children ?? t('Simulated')}</span>;
}

export const pct = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${Math.round(100 * x)}%`);
export const deg = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${Math.round(x)}°`);
export const sec = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x.toFixed(1)} s`);

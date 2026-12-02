// Versions of the movement-intelligence algorithms. Every stored analytical result carries the version of the
// algorithm that produced it, so results computed by different versions are never silently mixed.
//
// Bump a version when the numbers it produces can change for the same input. Persisted records keep the
// version they were computed with; readers compare versions before combining records.

export const INTELLIGENCE_VERSIONS = {
  /** Heading-free segment representation (signal/features.ts). */
  features: 'features-1.0',
  /** Movement units, demonstration segmentation (segmentation/*). */
  segmentation: 'seg-1.0',
  /** Reference model: DBA barycenter + variability envelope (reference/build.ts). */
  reference: 'ref-1.0',
  /** Open-set recognizer (recognition/recognizer.ts). */
  recognition: 'rec-1.0',
  /** Per-repetition analysis and deviation model (analysis/rep.ts). */
  analysis: 'rep-1.0',
  /** Adaptive coach: challenge controller, fatigue trend, feedback policy (coach/*). */
  coach: 'coach-1.0',
  /** Longitudinal movement twin (twin/twin.ts). */
  twin: 'twin-1.0',
  /** Recommendation rules (planning/recommend.ts). */
  planning: 'plan-1.0',
} as const;

export type IntelligenceComponent = keyof typeof INTELLIGENCE_VERSIONS;

/** One string for the whole engine — stored with sessions so a reader knows which pipeline produced them. */
export const INTELLIGENCE_ENGINE_VERSION = Object.values(INTELLIGENCE_VERSIONS).join('|');

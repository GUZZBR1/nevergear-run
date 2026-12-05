import { approach, clamp } from './math.ts';
import type { NpcGait } from './types.ts';

export interface RivalProfile {
  name: string;
  /** Flat pace as a share of the reference speed. */
  pace: number;
  /** 0–1: how little a climb slows this runner. */
  climb: number;
  /** 0–1: how much this runner gains downhill. */
  descent: number;
  /** Effort over the first fifth and over the last eighth of the race; 1 is sustainable. */
  start: number;
  kick: number;
  /** Higher tires more slowly. */
  endurance: number;
}

export const RIVALS: readonly RivalProfile[] = [
  { name: 'Bia', pace: 0.97, climb: 0.9, descent: 0.3, start: 1, kick: 1.08, endurance: 1.2 },
  { name: 'Caio', pace: 0.99, climb: 0.3, descent: 1, start: 1, kick: 1.08, endurance: 1 },
  { name: 'Duda', pace: 1.02, climb: 0.5, descent: 0.5, start: 1.18, kick: 1, endurance: 0.8 },
  { name: 'Enzo', pace: 0.95, climb: 0.6, descent: 0.6, start: 0.95, kick: 1.22, endurance: 1.1 },
  { name: 'Lia', pace: 1, climb: 0.6, descent: 0.6, start: 1, kick: 1.1, endurance: 1.3 },
  { name: 'Rafa', pace: 1.05, climb: 0.7, descent: 0.7, start: 1.05, kick: 1.1, endurance: 1.1 },
  { name: 'Nina', pace: 1.01, climb: 1, descent: 0.2, start: 0.98, kick: 1.05, endurance: 1.4 },
  { name: 'Theo', pace: 1.03, climb: 0.2, descent: 0.9, start: 1.12, kick: 1.05, endurance: 0.9 },
  { name: 'Malu', pace: 0.96, climb: 0.5, descent: 0.8, start: 0.96, kick: 1.18, endurance: 1.2 },
  { name: 'Igor', pace: 1, climb: 0.4, descent: 0.4, start: 1.25, kick: 1, endurance: 0.65 },
  { name: 'Sol', pace: 0.93, climb: 0.8, descent: 0.5, start: 0.95, kick: 1.12, endurance: 1.5 },
  { name: 'Davi', pace: 0.9, climb: 0.5, descent: 0.5, start: 1.08, kick: 1.05, endurance: 0.8 },
  { name: 'Yara', pace: 0.87, climb: 0.6, descent: 0.4, start: 1, kick: 1.1, endurance: 1 },
  { name: 'Beto', pace: 0.84, climb: 0.3, descent: 0.7, start: 1.15, kick: 1, endurance: 0.7 },
  { name: 'Cris', pace: 0.81, climb: 0.4, descent: 0.4, start: 0.97, kick: 1.15, endurance: 1.1 },
];

const START_SHARE = 0.2;
const KICK_SHARE = 0.875;
/** Climbs this steep are walked by a runner who is getting tired. */
const HIKE_GRADE = 0.12;
const HIKE_BELOW_STAMINA = 0.6;
/** Once walking, the runner keeps walking until this recovered: no flicker at the threshold. */
const HIKE_UNTIL_STAMINA = 0.75;
const HIKE_SPEED = 0.48;
const DRAIN_EFFORT = 0.08;
const DRAIN_CLIMB = 0.09;
const RECOVER = 0.012;
const HIKE_RECOVER = 0.02;
/** Below this stamina the legs start to go. */
const TIRED_BELOW = 0.4;
const TIRED_SPEED = 0.7;

export interface Effort {
  speed: number;
  stamina01: number;
  gait: NpcGait;
}

/**
 * One step of a rival's decisions: how hard to push at this point of the race, whether to walk the
 * climb, and what that costs. `pull` is the small catch-up factor that keeps the player in the race.
 */
export function rivalStep(
  profile: RivalProfile,
  state: Effort,
  context: { grade: number; progress01: number; referenceSpeed: number; pull: number },
  dt: number,
): Effort {
  if (!Number.isFinite(profile.endurance) || !(profile.endurance > 0)) {
    throw new RangeError('Rival endurance must be a positive finite number');
  }
  const { grade, progress01 } = context;
  const effort = progress01 < START_SHARE ? profile.start : progress01 >= KICK_SHARE ? profile.kick : 1;
  const tired = state.stamina01 < (state.gait === 'hike' ? HIKE_UNTIL_STAMINA : HIKE_BELOW_STAMINA);
  const hiking = grade >= HIKE_GRADE && tired && progress01 < KICK_SHARE;
  const terrain =
    grade > 0
      ? Math.max(0.35, 1 - grade * (3.5 - 2 * profile.climb))
      : 1 + Math.min(-grade, 0.15) * (0.4 + 1.4 * profile.descent);
  const legs = TIRED_SPEED + (1 - TIRED_SPEED) * clamp(state.stamina01 / TIRED_BELOW, 0, 1);
  const target =
    context.referenceSpeed * profile.pace * context.pull * (hiking ? HIKE_SPEED : terrain * effort * legs);

  const drain = hiking
    ? -HIKE_RECOVER
    : (Math.max(0, effort - 1) * DRAIN_EFFORT + Math.max(0, grade) * DRAIN_CLIMB) / profile.endurance;
  const recover = !hiking && effort <= 1 && grade <= 0 ? RECOVER : 0;
  return {
    speed: approach(state.speed, target, dt, 0.8),
    stamina01: clamp(state.stamina01 + (recover - drain) * dt, 0, 1),
    gait: hiking ? 'hike' : 'run',
  };
}

import { median } from './math.ts';
import type { Point3 } from './types.ts';

const LEFT_SHOULDER = 11;
const RIGHT_SHOULDER = 12;
const LEFT_ELBOW = 13;
const RIGHT_ELBOW = 14;
const LEFT_KNEE = 25;
const RIGHT_KNEE = 26;
const LEFT_ANKLE = 27;
const RIGHT_ANKLE = 28;

const MIN_CONFIDENCE = 0.35;
const MIN_SHOULDER_WIDTH = 0.04;
/** Alternating difference (in shoulder widths) needed to register a step half-cycle. */
const LEG_THRESHOLD_SW = 0.06;
/** Upper-arm (shoulder -> elbow) swing threshold in shoulder widths. */
const ARM_THRESHOLD_SW = 0.05;
const MIN_STEP_GAP_MS = 250;
const MAX_STEP_GAP_MS = 1600;
const MIN_STEPS = 2;
const PACE_WINDOW = 5;

export interface KneeWalkReading {
  walking: boolean;
  cadenceSpm: number;
}

function visible(point: Point3 | undefined): point is Point3 {
  return Boolean(point) && (point!.visibility ?? 1) >= MIN_CONFIDENCE;
}

/** Tracks alternating positive/negative half-cycles of a single normalized biomechanical signal. */
class AlternationChannel {
  private lastSign: -1 | 0 | 1 = 0;
  private lastStepAt?: number;
  private gaps: number[] = [];

  private readonly threshold: number;

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  update(diffSw: number | undefined, nowMs: number): KneeWalkReading {
    if (diffSw !== undefined) {
      const sign: -1 | 0 | 1 = diffSw >= this.threshold ? 1 : diffSw <= -this.threshold ? -1 : 0;
      if (sign !== 0 && sign !== this.lastSign) {
        if (this.lastSign !== 0 && this.lastStepAt !== undefined) {
          const gap = nowMs - this.lastStepAt;
          if (gap >= MIN_STEP_GAP_MS && gap <= MAX_STEP_GAP_MS) {
            this.gaps = [...this.gaps, gap].slice(-PACE_WINDOW);
            this.lastStepAt = nowMs;
          } else if (gap > MAX_STEP_GAP_MS) {
            this.gaps = [];
            this.lastStepAt = nowMs;
          }
        } else {
          this.lastStepAt = nowMs;
        }
        this.lastSign = sign;
      }
    }
    return this.stale(nowMs);
  }

  private stale(nowMs: number): KneeWalkReading {
    if (this.lastStepAt === undefined || nowMs - this.lastStepAt > MAX_STEP_GAP_MS || this.gaps.length < MIN_STEPS) {
      if (this.lastStepAt !== undefined && nowMs - this.lastStepAt > MAX_STEP_GAP_MS) this.reset();
      return { walking: false, cadenceSpm: 0 };
    }
    return { walking: true, cadenceSpm: 60_000 / median(this.gaps) };
  }

  reset(): void {
    this.lastSign = 0;
    this.lastStepAt = undefined;
    this.gaps = [];
  }
}

/**
 * Detects walking in place from alternating lower-body lift (ankles/knees) OR
 * alternating upper-arm swing measured from shoulder to elbow (biceps width & height).
 */
export class KneeWalkDetector {
  private readonly legs = new AlternationChannel(LEG_THRESHOLD_SW);
  private readonly armWidth = new AlternationChannel(ARM_THRESHOLD_SW);
  private readonly armHeight = new AlternationChannel(ARM_THRESHOLD_SW);

  update(landmarks: readonly Point3[], nowMs: number, frameWidth = 0, frameHeight = 0): KneeWalkReading {
    const ls = landmarks[LEFT_SHOULDER];
    const rs = landmarks[RIGHT_SHOULDER];
    const aspect = frameHeight > 0 && frameWidth > 0 ? frameHeight / frameWidth : 720 / 1280;
    const width = visible(ls) && visible(rs) ? Math.hypot(rs.x - ls.x, (rs.y - ls.y) * aspect) : 0;
    const valid = width >= MIN_SHOULDER_WIDTH;

    let legDiff: number | undefined;
    let armWidthDiff: number | undefined;
    let armHeightDiff: number | undefined;

    if (valid && ls && rs) {
      const la = landmarks[LEFT_ANKLE];
      const ra = landmarks[RIGHT_ANKLE];
      const lk = landmarks[LEFT_KNEE];
      const rk = landmarks[RIGHT_KNEE];
      if (visible(la) && visible(ra)) legDiff = ((la.y - ra.y) * aspect) / width;
      else if (visible(lk) && visible(rk)) legDiff = ((lk.y - rk.y) * aspect) / width;

      const le = landmarks[LEFT_ELBOW];
      const re = landmarks[RIGHT_ELBOW];
      if (visible(le) && visible(re)) {
        // Upper-arm (shoulder -> elbow) asymmetry in width (x) and vertical projection (y).
        armWidthDiff = (le.x - ls.x + (re.x - rs.x)) / width;
        armHeightDiff = ((le.y - ls.y - (re.y - rs.y)) * aspect) / width;
      }
    }

    const legReading = this.legs.update(legDiff, nowMs);
    const armWidthReading = this.armWidth.update(armWidthDiff, nowMs);
    const armHeightReading = this.armHeight.update(armHeightDiff, nowMs);

    if (legReading.walking) return legReading;
    if (armWidthReading.walking) return armWidthReading;
    if (armHeightReading.walking) return armHeightReading;
    return { walking: false, cadenceSpm: 0 };
  }

  reset(): void {
    this.legs.reset();
    this.armWidth.reset();
    this.armHeight.reset();
  }
}

/** Maps a walking cadence (steps/min) to a virtual m/s centered on the 1.8 m/s walk animation anchor. */
export function walkSpeedFromCadence(cadenceSpm: number): number {
  if (cadenceSpm <= 0) return 0;
  return Math.min(2.2, Math.max(1.1, (cadenceSpm / 100) * 1.8));
}

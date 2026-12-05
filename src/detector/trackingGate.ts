import type { PoseSnapshot, TrackingState } from './types.ts';
import { landmarkConfidence } from './math.ts';

const CORE_BODY_LANDMARKS = [11, 12, 23, 24] as const;
/**
 * Per-landmark confidence floor to enter 'tracked' — the BlazePose author's recommended sigmoid
 * threshold (mediapipe issue #1351: "reasonable threshold will be 0.5").
 */
const CONFIDENCE_FLOOR = 0.5;
/**
 * Dual-threshold hysteresis floor for a previously confirmed runner: fast motion blur dips
 * MediaPipe's landmark visibility score by ~15-25% even while the ROI tracker is still locked on.
 */
export const STAY_TRACKED_FLOOR = 0.35;
/**
 * Consecutive good frames to confirm tracking. Reacquisition stays fast because gesture
 * reaction needs it; only presence abandonment is slow (DeepSORT confirms in 3 frames too).
 */
const GOOD_FRAMES_TO_TRACKED = 3;
/**
 * Continuous time without a single good frame before the gate gives up on the player's
 * presence. Production trackers converge on ~0.5–1 s for abandoning a track (DeepSORT
 * max_age 30 frames ≈ 1 s at 30 fps; tf.js pose tracker maxAge 1000 ms; VRM retarget 0.5 s),
 * while nothing reacts in ~130 ms — the frame-count window this replaces. Measured on
 * timestamps rather than frame counts so a 15 fps stream gets the same grace as 30 fps,
 * and a dropped frame cannot shrink the window.
 */
export const LOST_AFTER_MS = 800;

type LandmarkSpace = 'image' | 'world';

/**
 * Temporal hysteresis on body-part visibility: 'tracked' after a few consecutive good
 * frames, 'lost' only after a sustained blackout, 'degraded' in between. Once confirmed,
 * the lower confidence floor survives unusable geometry until the last usable frame expires.
 */
export class TrackingGate {
  private readonly requiredIndices: readonly number[];
  private readonly space: LandmarkSpace;
  private goodFrames = 0;
  private lastGoodAt?: number;
  private state: TrackingState = 'lost';
  private confirmed = false;

  constructor(requiredIndices: readonly number[] = CORE_BODY_LANDMARKS, space: LandmarkSpace = 'image') {
    this.requiredIndices = requiredIndices;
    this.space = space;
  }

  evaluate(
    snapshot: PoseSnapshot,
    requiredIndices: readonly number[] = this.requiredIndices,
    space: LandmarkSpace = this.space,
    /** Whether the joints form geometry usable by the motion detectors. */
    geometryValid = true,
  ): { state: TrackingState; confidence: number; confirmed: boolean } {
    const points = space === 'world' ? snapshot.worldLandmarks : snapshot.landmarks;
    const required = requiredIndices.map((index) => points[index]);
    const complete = required.length > 0 && required.every((point) => point !== undefined);
    const observedConfidence = complete ? landmarkConfidence(...required) : 0;
    const blackoutMs =
      this.lastGoodAt === undefined ? Number.POSITIVE_INFINITY : snapshot.timestampMs - this.lastGoodAt;
    if (blackoutMs >= LOST_AFTER_MS) {
      this.goodFrames = 0;
      this.lastGoodAt = undefined;
      this.confirmed = false;
      this.state = 'lost';
    }

    const confidence = geometryValid ? observedConfidence : 0;
    if (!geometryValid) {
      this.goodFrames = 0;
      this.state = this.lastGoodAt === undefined ? 'lost' : 'degraded';
      return { state: this.state, confidence, confirmed: this.confirmed };
    }

    const activeFloor = this.confirmed ? STAY_TRACKED_FLOOR : CONFIDENCE_FLOOR;
    if (complete && observedConfidence >= activeFloor) {
      if (observedConfidence >= CONFIDENCE_FLOOR) this.goodFrames += 1;
      else this.goodFrames = 0;
      this.lastGoodAt = snapshot.timestampMs;
      if (this.confirmed) this.state = 'tracked';
      else if (this.goodFrames >= GOOD_FRAMES_TO_TRACKED) {
        this.confirmed = true;
        this.state = 'tracked';
      } else this.state = 'degraded';
    } else {
      this.goodFrames = 0;
      if (this.lastGoodAt === undefined) {
        this.state = 'lost';
        this.confirmed = false;
      } else this.state = 'degraded';
    }
    return { state: this.state, confidence, confirmed: this.confirmed };
  }

  reset(): void {
    this.goodFrames = 0;
    this.lastGoodAt = undefined;
    this.state = 'lost';
    this.confirmed = false;
  }
}

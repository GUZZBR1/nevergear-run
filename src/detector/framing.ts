import type { PoseSnapshot } from './types.ts';
import { isFinitePoint, landmarkConfidence } from './math.ts';

/** The warning waits this long: a head that dips out during a hop or a stride is not worth a word. */
const HEAD_OUT_AFTER_MS = 1500;
/** Once shown, the head has to come clearly back inside. */
const HEAD_BACK_MARGIN = 0.02;
/** Minimum confidence to trust an in-frame nose reading; out-of-frame noses naturally score low. */
const HEAD_MIN_CONFIDENCE = 0.3;

/**
 * BlazePose finds a person through the face and assumes the head is visible
 * (https://arxiv.org/abs/2006.10204). With it cut off, a running player is lost or drawn upside down.
 */
export class HeadWarning {
  private outSince?: number;
  private shown = false;

  /** Whether to ask the player to get their head back into the picture. */
  update(snapshot: PoseSnapshot): boolean {
    const nose = snapshot.landmarks[0];
    // Out-of-frame noses (y < 0) naturally receive low visibility from MediaPipe, so only gate
    // confidence on in-frame readings (avoiding low-confidence occlusions clearing a warning).
    if (!isFinitePoint(nose) || (nose.y >= 0 && landmarkConfidence(nose) < HEAD_MIN_CONFIDENCE)) return this.shown;
    if (nose.y >= (this.shown ? HEAD_BACK_MARGIN : 0)) {
      this.outSince = undefined;
      this.shown = false;
    } else {
      this.outSince ??= snapshot.timestampMs;
      if (snapshot.timestampMs - this.outSince >= HEAD_OUT_AFTER_MS) this.shown = true;
    }
    return this.shown;
  }

  reset(): void {
    this.outSince = undefined;
    this.shown = false;
  }
}

/** Hips above shoulders cannot be a standing player: the tracker is hallucinating. */
export function upsideDown(snapshot: PoseSnapshot): boolean {
  const [leftShoulder, rightShoulder, leftHip, rightHip] = [11, 12, 23, 24].map((index) => snapshot.landmarks[index]);
  if (
    !isFinitePoint(leftShoulder) ||
    !isFinitePoint(rightShoulder) ||
    !isFinitePoint(leftHip) ||
    !isFinitePoint(rightHip)
  )
    return false;
  if (landmarkConfidence(leftShoulder, rightShoulder, leftHip, rightHip) < 0.5) return false;
  return leftHip.y + rightHip.y < leftShoulder.y + rightShoulder.y;
}

/** Room the head needs above it before a race: a real clip with the nose at the edge read poorly. */
const MIN_HEADROOM = 0.1;
const MIN_SHOULDER_SPAN = 0.12;
const MAX_SHOULDER_SPAN = 0.42;
const MIN_CENTER_X = 0.3;
const MAX_CENTER_X = 0.7;

/**
 * What is wrong with the picture, as a language-neutral code: game rules compare these tokens,
 * so they must never be display text. the page translates them.
 */
export type FramingAdvice = 'no-body' | 'too-close' | 'headroom' | 'too-far' | 'off-center';

/** What the player should change before a race, or undefined when the picture is good. */
export function framingAdvice(snapshot: PoseSnapshot): FramingAdvice | undefined {
  const [nose, left, right] = [0, 11, 12].map((index) => snapshot.landmarks[index]);
  if (
    !isFinitePoint(nose) ||
    !isFinitePoint(left) ||
    !isFinitePoint(right) ||
    landmarkConfidence(left, right) < 0.5 ||
    (nose.y >= 0 && landmarkConfidence(nose) < 0.5)
  )
    return 'no-body';
  const span = Math.abs(left.x - right.x);
  if (span > MAX_SHOULDER_SPAN) return 'too-close';
  if (nose.y < MIN_HEADROOM) return 'headroom';
  if (span < MIN_SHOULDER_SPAN) return 'too-far';
  const center = (left.x + right.x) / 2;
  if (center < MIN_CENTER_X || center > MAX_CENTER_X) return 'off-center';
  return undefined;
}

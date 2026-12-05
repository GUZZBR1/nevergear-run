import type { Point3, PoseSnapshot } from './types.ts';
import { landmarkConfidence, visibleImagePoint } from './math.ts';

/** One frame of the upper body, in image units scaled so x and y share the shoulder width's units. */
export interface TorsoVerticalSample {
  timestampMs: number;
  /**
   * Shoulder, head, arm, hip and alternating-knee heights (image y, growing downward),
   * shoulder-midpoint x, and the slowly measured shoulder width. Optional lower/arm cues are NaN
   * whenever their landmarks are hidden or outside the camera frame.
   */
  shoulders: {
    left: number;
    right: number;
    width: number;
    head: number;
    x: number;
    leftWrist: number;
    rightWrist: number;
    leftElbow: number;
    rightElbow: number;
    hips: number;
    kneeDelta: number;
  };
}

const MIN_SHOULDER_WIDTH = 0.02;
const CORE_MIN_CONFIDENCE = 0.5;
const ARM_MIN_CONFIDENCE = 0.3;
const HIP_MIN_CONFIDENCE = 0.55;
const KNEE_MIN_CONFIDENCE = 0.6;
/** The shoulder width is a scale, not a signal: it follows the player slowly. */
const WIDTH_FOLLOW = 0.03;
/**
 * Fast movement makes the tracker snap one shoulder onto the other for a frame: real recordings show
 * the width falling from 0.28 to 0.01. Such a frame is dropped. Set to 0.40 (rather than 0.60) so
 * natural upper-body sprint rotation (~50–65°) is accepted while snapped collapses are still rejected.
 * A player who really turned or moved away stays narrow, so after this long the new width is believed.
 */
const BROKEN_WIDTH_RATIO = 0.4;
const BROKEN_PATIENCE_MS = 400;

function imageHeight(point: Point3 | undefined, aspect: number, confidence: number): number {
  return visibleImagePoint(point, confidence) ? point.y * aspect : Number.NaN;
}

/**
 * Shared upper-body channel: every running, walking, jumping and intensity detector reads the same
 * frame through it. Only the shoulders are required (hips sit at the bottom edge of a laptop
 * webcam or behind the swinging arms); frames with an unreadable or broken shoulder line give
 * no sample.
 */
export class TorsoVerticalChannel {
  private widthScale?: number;
  private brokenSince?: number;

  update(snapshot: PoseSnapshot, minShoulderConfidence = CORE_MIN_CONFIDENCE): TorsoVerticalSample | undefined {
    const l = snapshot.landmarks;
    const leftShoulder = l[11];
    const rightShoulder = l[12];
    if (!leftShoulder || !rightShoulder) return undefined;
    if (landmarkConfidence(leftShoulder, rightShoulder) < minShoulderConfidence) return undefined;
    const aspect =
      snapshot.frameHeight > 0 && snapshot.frameWidth > 0 ? snapshot.frameHeight / snapshot.frameWidth : 720 / 1280;
    const width = Math.hypot(leftShoulder.x - rightShoulder.x, (leftShoulder.y - rightShoulder.y) * aspect);
    const x = (leftShoulder.x + rightShoulder.x) / 2;
    if (!Number.isFinite(width) || !Number.isFinite(x) || !Number.isFinite(leftShoulder.y + rightShoulder.y))
      return undefined;

    if (this.widthScale !== undefined && width < this.widthScale * BROKEN_WIDTH_RATIO) {
      this.brokenSince ??= snapshot.timestampMs;
      if (snapshot.timestampMs - this.brokenSince < BROKEN_PATIENCE_MS) return undefined;
      this.widthScale = undefined;
    }
    this.brokenSince = undefined;
    if (width >= MIN_SHOULDER_WIDTH)
      this.widthScale =
        this.widthScale === undefined ? width : this.widthScale + (width - this.widthScale) * WIDTH_FOLLOW;
    if (this.widthScale === undefined) return undefined;

    const leftHip = l[23];
    const rightHip = l[24];
    const hipsValid =
      visibleImagePoint(leftHip, HIP_MIN_CONFIDENCE) &&
      visibleImagePoint(rightHip, HIP_MIN_CONFIDENCE) &&
      leftHip.y > leftShoulder.y &&
      rightHip.y > rightShoulder.y;
    const hips = hipsValid ? ((leftHip.y + rightHip.y) / 2) * aspect : Number.NaN;

    const leftKnee = l[25];
    const rightKnee = l[26];
    // Allow knees to reach or pass hip height during high-knee running; confidence and in-frame
    // checks still reject off-frame hallucinated legs while preserving the signed knee lift peak.
    const kneesValid =
      hipsValid &&
      visibleImagePoint(leftHip, KNEE_MIN_CONFIDENCE) &&
      visibleImagePoint(rightHip, KNEE_MIN_CONFIDENCE) &&
      visibleImagePoint(leftKnee, KNEE_MIN_CONFIDENCE) &&
      visibleImagePoint(rightKnee, KNEE_MIN_CONFIDENCE);
    const kneeDelta = kneesValid ? (leftKnee.y - leftHip.y - (rightKnee.y - rightHip.y)) * aspect : Number.NaN;

    return {
      timestampMs: snapshot.timestampMs,
      shoulders: {
        left: leftShoulder.y * aspect,
        right: rightShoulder.y * aspect,
        width: this.widthScale,
        head: imageHeight(l[0], aspect, CORE_MIN_CONFIDENCE),
        x,
        leftWrist: imageHeight(l[15], aspect, ARM_MIN_CONFIDENCE),
        rightWrist: imageHeight(l[16], aspect, ARM_MIN_CONFIDENCE),
        leftElbow: imageHeight(l[13], aspect, ARM_MIN_CONFIDENCE),
        rightElbow: imageHeight(l[14], aspect, ARM_MIN_CONFIDENCE),
        hips,
        kneeDelta,
      },
    };
  }

  reset(): void {
    this.widthScale = this.brokenSince = undefined;
  }
}

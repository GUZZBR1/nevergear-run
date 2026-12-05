import { ContinuousSpeedEstimator, type ContinuousSpeedReading } from './detector/continuousSpeed.ts';
import { upsideDown } from './detector/framing.ts';
import { JumpDetector } from './detector/jumpDetector.ts';
import { LocomotionAnalyzer, type LocomotionReading } from './detector/locomotion.ts';
import { TorsoVerticalChannel } from './detector/torsoVertical.ts';
import { LOST_AFTER_MS, TrackingGate } from './detector/trackingGate.ts';
import type { PoseSnapshot, TrackingState } from './detector/types.ts';

/** Only the shoulders are required: hips sit at the bottom edge of a laptop webcam frame. */
const SHOULDERS = [11, 12] as const;
const COAST_TIMEOUT_MS = 600;
const COAST_HALF_LIFE_MS = 150;
const COAST_MIN_SPEED01 = 0.02;
/** Jump detection is necessarily causal; discard the short ascent already ingested before recognition. */
const JUMP_ASCENT_LOOKBACK_MS = 200;

export interface Controls {
  sprintSpeed01: number;
  cadenceSpm: number;
  trackingState: TrackingState;
}

export type RunEvent = { type: 'jump' } | { type: 'step'; side: 'left' | 'right' };

export interface RunResult {
  controls: Controls;
  locomotion: LocomotionReading;
  continuous: ContinuousSpeedReading;
  events: RunEvent[];
}

/** The locomotion part of NeverGear's ActionPipeline: one pose frame in, one running verdict out. */
export class RunPipeline {
  private readonly gate = new TrackingGate(SHOULDERS);
  private readonly channel = new TorsoVerticalChannel();
  private readonly analyzer = new LocomotionAnalyzer();
  private readonly continuousSpeed = new ContinuousSpeedEstimator();
  private readonly jump = new JumpDetector();
  private confirmed = false;
  private missingSince?: number;
  private coast?: { speed01: number; cadenceSpm: number; measuredAt: number };

  update(input: PoseSnapshot): RunResult {
    // Hips above shoulders is an impossible skeleton: treat the frame as having no player.
    const snapshot = upsideDown(input) ? { ...input, landmarks: [], worldLandmarks: [] } : input;
    const tracking = this.gate.evaluate(snapshot);
    if (tracking.state === 'tracked') this.confirmed = true;
    else if (tracking.state === 'lost') this.confirmed = false;
    const current = { ...snapshot, trackingState: tracking.state, bodyConfidence: tracking.confidence };

    const [ls, rs, lh, rh] = [11, 12, 23, 24].map((index) => snapshot.landmarks[index]);
    const shouldersConfident = [ls, rs].every((p) => p && (p.visibility ?? 0) >= 0.7 && (p.presence ?? 0) >= 0.7);
    const hips = [lh?.visibility ?? 0, rh?.visibility ?? 0];
    const oneHipVisible = Boolean(lh && rh) && Math.max(...hips) >= 0.5 && Math.min(...hips) < 0.5;
    const eligible =
      tracking.state === 'tracked' ||
      (shouldersConfident && oneHipVisible) ||
      (this.confirmed && tracking.state === 'degraded' && tracking.confidence >= 0.5);
    const sample = eligible ? this.channel.update(current) : undefined;
    const now = snapshot.timestampMs;
    const events: RunEvent[] = [];

    if (sample) {
      this.missingSince = undefined;
      const jumped = this.jump.update(sample);
      const cadenceSuspended = this.jump.suppressesCadence(now);
      const { cadence, reading } = this.analyzer.update(sample, current, now, cadenceSuspended, this.jump.hasLanded);
      if (jumped) this.continuousSpeed.discardSince(now - JUMP_ASCENT_LOOKBACK_MS);
      const continuous = this.continuousSpeed.update(sample, now, { suspend: cadenceSuspended });
      this.coast =
        cadence.speed01 > 0
          ? { speed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, measuredAt: now }
          : undefined;
      if (cadence.step) events.push({ type: 'step', side: cadence.step });
      if (jumped) events.push({ type: 'jump' });
      return {
        controls: { sprintSpeed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, trackingState: tracking.state },
        locomotion: reading,
        continuous,
        events,
      };
    }

    this.missingSince ??= now;
    const lost = tracking.state === 'lost' || now - this.missingSince >= LOST_AFTER_MS;
    const state: TrackingState = lost ? 'lost' : 'degraded';
    const locomotion = this.analyzer.update(undefined, current, now, this.jump.suppressesCadence(now)).reading;
    const continuous = this.continuousSpeed.update(undefined, now, { suspend: this.jump.suppressesCadence(now) });
    const controls = { ...this.coasted(now), trackingState: state };
    if (lost) this.forget();
    return { controls, locomotion, continuous, events };
  }

  /** Carries the last measured speed through a short tracking hole, fading to zero. */
  private coasted(now: number): { sprintSpeed01: number; cadenceSpm: number } {
    const stopped = { sprintSpeed01: 0, cadenceSpm: 0 };
    if (!this.coast) return stopped;
    const age = now - this.coast.measuredAt;
    const fade = 0.5 ** (age / COAST_HALF_LIFE_MS);
    const sprintSpeed01 = this.coast.speed01 * fade;
    if (age > COAST_TIMEOUT_MS || sprintSpeed01 < COAST_MIN_SPEED01) return stopped;
    return { sprintSpeed01, cadenceSpm: this.coast.cadenceSpm * fade };
  }

  reset(): void {
    this.forget();
    this.gate.reset();
    this.missingSince = undefined;
  }

  /** Drops everything measured from a player who is gone. */
  private forget(): void {
    this.analyzer.reset();
    this.continuousSpeed.reset();
    this.jump.reset();
    this.channel.reset();
    this.confirmed = false;
    this.coast = undefined;
  }
}

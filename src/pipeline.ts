import { upsideDown } from './detector/framing.ts';
import { JumpDetector } from './detector/jumpDetector.ts';
import { LocomotionAnalyzer, type LocomotionReading } from './detector/locomotion.ts';
import { TorsoVerticalChannel } from './detector/torsoVertical.ts';
import { STAY_TRACKED_FLOOR, TrackingGate } from './detector/trackingGate.ts';
import type { PoseSnapshot, TrackingState } from './detector/types.ts';

/** Only the shoulders are required: hips sit at the bottom edge of a laptop webcam frame. */
const SHOULDERS = [11, 12] as const;
const COAST_TIMEOUT_MS = 600;
const COAST_HALF_LIFE_MS = 150;
const COAST_MIN_SPEED01 = 0.02;

export interface Controls {
  sprintSpeed01: number;
  cadenceSpm: number;
  trackingState: TrackingState;
}

export type RunEvent = { type: 'jump' } | { type: 'step'; side: 'left' | 'right' };

export interface RunResult {
  controls: Controls;
  locomotion: LocomotionReading;
  events: RunEvent[];
}

/** The locomotion part of NeverGear's ActionPipeline: one pose frame in, one running verdict out. */
export class RunPipeline {
  private readonly gate = new TrackingGate(SHOULDERS);
  private readonly channel = new TorsoVerticalChannel();
  private readonly analyzer = new LocomotionAnalyzer();
  private readonly jump = new JumpDetector();
  private confirmed = false;
  private gateTracked = false;
  private coast?: { speed01: number; cadenceSpm: number; measuredAt: number };

  update(input: PoseSnapshot): RunResult {
    // Hips above shoulders is an impossible skeleton: treat the frame as having no player.
    const snapshot = upsideDown(input) ? { ...input, landmarks: [], worldLandmarks: [] } : input;
    const empty = { ...snapshot, landmarks: [], worldLandmarks: [] };
    const sample = this.channel.update(snapshot, this.gateTracked ? STAY_TRACKED_FLOOR : undefined);
    // Only frames with a usable torso geometry advance TrackingGate confirmation and extend the
    // grace window; confident-but-collapsed shoulders count as missing and stay lost past timeout.
    const tracking = this.gate.evaluate(sample ? snapshot : empty);
    this.gateTracked = tracking.state === 'tracked';
    if (tracking.state === 'tracked') this.confirmed = true;
    else if (tracking.state === 'lost') this.confirmed = false;
    const current = { ...snapshot, trackingState: tracking.state, bodyConfidence: tracking.confidence };

    const eligible =
      tracking.state === 'tracked' ||
      (this.confirmed && tracking.state === 'degraded' && tracking.confidence >= 0.5);
    const now = snapshot.timestampMs;
    const events: RunEvent[] = [];

    if (sample && eligible) {
      const jumped = this.jump.update(sample);
      const { cadence, reading } = this.analyzer.update(
        sample,
        current,
        now,
        this.jump.suppressesCadence(now),
        this.jump.isGrounded,
        jumped,
      );
      this.coast =
        cadence.speed01 > 0
          ? { speed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, measuredAt: now }
          : undefined;
      if (cadence.step) events.push({ type: 'step', side: cadence.step });
      if (jumped) events.push({ type: 'jump' });
      return {
        controls: { sprintSpeed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, trackingState: tracking.state },
        locomotion: reading,
        events,
      };
    }

    if (tracking.state === 'lost') {
      this.forget();
      const lostSnapshot = { ...empty, trackingState: 'lost' as const, bodyConfidence: 0 };
      const locomotion = this.analyzer.update(undefined, lostSnapshot, now, false).reading;
      return {
        controls: { sprintSpeed01: 0, cadenceSpm: 0, trackingState: 'lost' },
        locomotion,
        events,
      };
    }
    const locomotion = this.analyzer.update(undefined, current, now, this.jump.suppressesCadence(now)).reading;
    const controls = { ...this.coasted(now), trackingState: 'degraded' as const };
    return { controls, locomotion, events };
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
    this.gateTracked = false;
  }

  /** Drops everything measured from a player who is gone. */
  private forget(): void {
    this.analyzer.reset();
    this.jump.reset();
    this.channel.reset();
    this.confirmed = false;
    this.coast = undefined;
  }
}

import { describe, expect, it } from 'vitest';
import { ArmCadenceTracker } from '../src/detector/armCadence.ts';
import { LocomotionAnalyzer } from '../src/detector/locomotion.ts';
import { TorsoVerticalChannel } from '../src/detector/torsoVertical.ts';
import type { PoseSnapshot } from '../src/detector/types.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function withArmSwing(
  base: PoseSnapshot,
  t: number,
  options: {
    cycleMs?: number;
    wristCycleMs?: number;
    inPhase?: boolean;
    elbowConfidence?: number;
    elbowXOutOfFrame?: boolean;
    shoulderYawZ?: number;
  } = {},
): PoseSnapshot {
  const cycleMs = options.cycleMs ?? 667; // ~180 spm
  const wristCycleMs = options.wristCycleMs ?? cycleMs;
  const elbowConf = options.elbowConfidence ?? 0.95;
  const z = 0.18 * Math.sin((2 * Math.PI * t) / cycleMs);
  const wz = 0.22 * Math.sin((2 * Math.PI * t) / wristCycleMs);
  const rightSign = options.inPhase ? 1 : -1;
  const yawZ = options.shoulderYawZ ?? 0;

  const landmarks = base.landmarks.map((point, index) => {
    if (index === 13)
      return { ...point, x: options.elbowXOutOfFrame ? -0.1 : 0.4, y: 0.4, visibility: elbowConf, presence: elbowConf };
    if (index === 14) return { ...point, x: 0.6, y: 0.4, visibility: elbowConf, presence: elbowConf };
    return point;
  });
  const worldLandmarks = base.worldLandmarks.map((point, index) => {
    if (index === 11) return { ...point, z: yawZ };
    if (index === 12) return { ...point, z: -yawZ };
    if (index === 13) return { x: 0.2, y: -0.1, z, visibility: elbowConf, presence: elbowConf };
    if (index === 14) return { x: -0.2, y: -0.1, z: rightSign * z, visibility: elbowConf, presence: elbowConf };
    if (index === 15) return { x: 0.2, y: 0.1, z: wz, visibility: 0.95, presence: 0.95 };
    if (index === 16) return { x: -0.2, y: 0.1, z: rightSign * wz, visibility: 0.95, presence: 0.95 };
    return point;
  });
  return { ...base, landmarks, worldLandmarks };
}

describe('ArmCadenceTracker', () => {
  it('measures steady anti-phase sagittal arm swing accurately', () => {
    const tracker = new ArmCadenceTracker();
    let measurement = tracker.update(withArmSwing(pose(0), 0, { cycleMs: 667 }));
    for (let t = 33; t <= 2500; t += 33) {
      measurement = tracker.update(withArmSwing(pose(t), t, { cycleMs: 667 }));
    }
    expect(measurement.fresh).toBe(true);
    expect(measurement.cadenceSpm).toBeGreaterThan(172);
    expect(measurement.cadenceSpm).toBeLessThan(188);
    expect(measurement.confidence01).toBeGreaterThan(0.5);
  });

  it('rejects out-of-frame elbows, in-phase swinging, low confidence, and sideways yaw', () => {
    for (const opts of [
      { elbowXOutOfFrame: true },
      { inPhase: true },
      { elbowConfidence: 0.2 },
      { shoulderYawZ: 0.12 }, // |0.12 - (-0.12)| / 0.4 = 0.6 > MAX_SAMPLE_FRONTAL_Z (0.45)
      { cycleMs: 667, wristCycleMs: 400 },
    ]) {
      const tracker = new ArmCadenceTracker();
      let last = tracker.update(withArmSwing(pose(0), 0, opts));
      for (let t = 33; t <= 2500; t += 33) last = tracker.update(withArmSwing(pose(t), t, opts));
      expect(last.cadenceSpm).toBe(0);
    }
  });

  it('stops reporting fresh immediately when elbows vanish and expires after MEASUREMENT_HOLD_MS', () => {
    const tracker = new ArmCadenceTracker();
    let lastRealT = 0;
    for (let t = 0; t <= 2000; t += 33) {
      lastRealT = t;
      tracker.update(withArmSwing(pose(t), t, { cycleMs: 450 }));
    }
    const empty = (t: number): PoseSnapshot => ({ ...pose(t), landmarks: [], worldLandmarks: [] });

    const firstMissing = tracker.update(empty(lastRealT + 33), lastRealT + 33);
    expect(firstMissing.fresh).toBe(false);
    expect(firstMissing.measuredAtMs).toBe(lastRealT);
    expect(firstMissing.cadenceSpm).toBeGreaterThan(0);

    const expired = tracker.update(empty(lastRealT + 450), lastRealT + 450);
    expect(expired.fresh).toBe(false);
    expect(expired.cadenceSpm).toBe(0);
    expect(expired.confidence01).toBe(0);
  });
});

describe('LocomotionAnalyzer arm cadence fusion', () => {
  it('never opens running admission from arm swing alone', () => {
    const channel = new TorsoVerticalChannel();
    const analyzer = new LocomotionAnalyzer();
    let last;
    for (let t = 0; t <= 4000; t += 33) {
      const snap = withArmSwing(pose(t), t, { cycleMs: 600 });
      last = analyzer.update(channel.update(snap), snap, t);
    }
    expect(last!.reading.gait).toBe('still');
    expect(last!.reading.cadenceSpm).toBe(0);
  });

  it('fuses agreeing arm cadence with torso bounce and ignores large disagreement', () => {
    const runWith = (armCycleMs: number) => {
      const channel = new TorsoVerticalChannel();
      const analyzer = new LocomotionAnalyzer();
      let last;
      for (let t = 0; t <= 4500; t += 33) {
        // 160 spm torso bounce
        const base = poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * (160 / 60) * t) / 1000));
        const snap = withArmSwing(base, t, { cycleMs: armCycleMs });
        last = analyzer.update(channel.update(snap), snap, t);
      }
      return last!;
    };

    // 180 spm arms (ratio 1.125 <= 1.3) fuses cleanly above 160 spm.
    const agreed = runWith(120_000 / 180);
    expect(agreed.measurement.measurementSource).toBe('fused');
    expect(agreed.reading.cadenceSpm).toBeGreaterThan(165);
    expect(agreed.reading.cadenceSpm).toBeLessThan(180);

    // 260 spm arms (ratio 1.625 > 1.3) is rejected so torso stays primary.
    const disagreed = runWith(120_000 / 260);
    expect(disagreed.measurement.measurementSource).not.toBe('fused');
    expect(disagreed.reading.cadenceSpm).toBeLessThan(172);
  });

  it('caps post-stride arm bridge pace at the last body-supported pace', () => {
    const channel = new TorsoVerticalChannel();
    const analyzer = new LocomotionAnalyzer();
    let maxBridgeSpm = 0;
    let supportedSpm = 0;
    for (let t = 0; t <= 5500; t += 33) {
      const running = t <= 4000;
      const base = running
        ? poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * (155 / 60) * t) / 1000))
        : pose(t);
      const snap = withArmSwing(base, t, { cycleMs: running ? 120_000 / 155 : 120_000 / 240 });
      const res = analyzer.update(channel.update(snap), snap, t);
      if (t <= 4000 && res.reading.cadenceSpm > 0) supportedSpm = res.reading.cadenceSpm;
      if (t > 4400 && res.measurement.measurementSource === 'arm') {
        maxBridgeSpm = Math.max(maxBridgeSpm, res.reading.cadenceSpm);
      }
    }
    expect(supportedSpm).toBeGreaterThan(140);
    expect(maxBridgeSpm).toBeLessThanOrEqual(supportedSpm + 1);
  });
});

import { describe, expect, it } from 'vitest';
import { TorsoVerticalChannel } from '../src/detector/torsoVertical.ts';
import { LOST_AFTER_MS, STAY_TRACKED_FLOOR, TrackingGate } from '../src/detector/trackingGate.ts';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

describe('TrackingGate', () => {
  it('confirms after 3 good frames, holds through STAY_TRACKED_FLOOR, and drops after LOST_AFTER_MS', () => {
    const gate = new TrackingGate([11, 12]);
    expect(gate.evaluate(pose(0, { confidence: 0.8 })).state).toBe('degraded');
    expect(gate.evaluate(pose(33, { confidence: 0.8 })).state).toBe('degraded');
    expect(gate.evaluate(pose(66, { confidence: 0.8 })).state).toBe('tracked');
    // Stays tracked during motion-blur dip inside [0.35, 0.50).
    expect(gate.evaluate(pose(100, { confidence: STAY_TRACKED_FLOOR })).state).toBe('tracked');
    // Drops to degraded below 0.35, then lost once blackout reaches LOST_AFTER_MS.
    expect(gate.evaluate(pose(150, { confidence: 0.2 })).state).toBe('degraded');
    expect(gate.evaluate(pose(100 + LOST_AFTER_MS - 1, { confidence: 0.2 })).state).toBe('degraded');
    expect(gate.evaluate(pose(100 + LOST_AFTER_MS, { confidence: 0.2 })).state).toBe('lost');

    gate.reset();
    expect(gate.evaluate(pose(2000, { confidence: 0.8 })).state).toBe('degraded');
  });

  it('supports evaluating world landmarks', () => {
    const gate = new TrackingGate([11, 12], 'world');
    const hiddenImage = pose(0, { hiddenLandmarks: [11, 12] });
    expect(gate.evaluate(hiddenImage).state).toBe('degraded');
    expect(gate.evaluate(pose(33, { hiddenLandmarks: [11, 12] })).state).toBe('degraded');
    expect(gate.evaluate(pose(66, { hiddenLandmarks: [11, 12] })).state).toBe('tracked');
  });
});

describe('TorsoVerticalChannel', () => {
  it('rejects brief collapsed shoulder widths and accepts sustained narrow widths after 400 ms', () => {
    const channel = new TorsoVerticalChannel();
    const initial = channel.update(pose(0))!;
    expect(initial.shoulders.width).toBeCloseTo(0.14, 4);

    const narrow = (t: number, span = 0.04) => {
      const base = pose(t);
      return {
        ...base,
        landmarks: base.landmarks.map((p, i) =>
          i === 11 ? { ...p, x: 0.5 - span / 2 } : i === 12 ? { ...p, x: 0.5 + span / 2 } : p,
        ),
      };
    };
    expect(channel.update(narrow(33))).toBeUndefined();
    expect(channel.update(narrow(399))).toBeUndefined();
    expect(channel.update(narrow(433))?.shoulders.width).toBeCloseTo(0.04, 4);
    // Below MIN_SHOULDER_WIDTH (0.02) stays rejected even past 400 ms.
    expect(channel.update(narrow(900, 0.005))).toBeUndefined();
    expect(channel.update(narrow(1400, 0.005))).toBeUndefined();
  });

  it('honors custom shoulder confidence override, falls back aspect on 0x0 frames, and drops NaN points', () => {
    const channel = new TorsoVerticalChannel();
    const blurred = pose(0, { confidence: 0.42 });
    expect(channel.update(blurred)).toBeUndefined();
    expect(channel.update(blurred, STAY_TRACKED_FLOOR)).toBeDefined();

    const zeroDims = { ...pose(33), frameWidth: 0, frameHeight: 0 };
    expect(channel.update(zeroDims)?.shoulders.left).toBeCloseTo(0.15 * (720 / 1280), 4);

    const nanShoulder = pose(66);
    nanShoulder.landmarks = nanShoulder.landmarks.map((p, i) => (i === 11 ? { ...p, x: Number.NaN } : p));
    expect(channel.update(nanShoulder)).toBeUndefined();
  });
});

describe('RunPipeline tracking handoff and coasting', () => {
  const runningFrame = (t: number, confidence = 0.95) =>
    poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * 2.5 * t) / 1000), confidence);

  it('stays tracked when shoulder confidence dips into [0.35, 0.50) during motion blur', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 3000; t += 33) pipeline.update(runningFrame(t, 0.9));
    for (let t = 3033; t <= 4200; t += 33) {
      const result = pipeline.update(runningFrame(t, 0.42));
      expect(result.controls.trackingState).toBe('tracked');
      expect(result.locomotion.gait).toBe('run');
    }
  });

  it('recovers a confirmed runner after one collapsed-shoulder frame during motion blur', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0, 0.9));
    for (let t = 33; t <= 1980; t += 33) result = pipeline.update(runningFrame(t, 0.9));
    expect(result.locomotion.gait).toBe('run');

    const collapsed = runningFrame(2013, 0.9);
    collapsed.landmarks = collapsed.landmarks.map((point, index) =>
      index === 11 || index === 12 ? { ...point, x: 0.5 } : point,
    );
    expect(pipeline.update(collapsed).controls.trackingState).toBe('degraded');

    result = pipeline.update(runningFrame(2046, 0.42));
    expect(result.controls.trackingState).toBe('tracked');
    for (let t = 2079; t <= 3300; t += 33) {
      result = pipeline.update(runningFrame(t, 0.42));
      expect(result.controls.trackingState).toBe('tracked');
    }
    expect(result.controls.sprintSpeed01).toBeGreaterThan(0);
    expect(result.locomotion.gait).toBe('run');
  });

  it('stays lost across sustained collapsed shoulder widths and requires 3 usable frames to recover', () => {
    const collapsed = (t: number) => {
      const base = pose(t);
      return {
        ...base,
        landmarks: base.landmarks.map((p, i) => (i === 11 || i === 12 ? { ...p, x: 0.5 } : p)),
      };
    };

    // Cold-start collapsed shoulders must stay lost and never pre-confirm the gate.
    const cold = new RunPipeline();
    for (let t = 0; t <= 1200; t += 33) {
      expect(cold.update(collapsed(t)).controls.trackingState).toBe('lost');
    }
    expect(cold.update(pose(1233)).controls.trackingState).toBe('degraded');
    expect(cold.update(pose(1266)).controls.trackingState).toBe('degraded');
    expect(cold.update(pose(1299)).controls.trackingState).toBe('tracked');

    // After tracking is established, collapsed shoulders time out to lost and stay lost indefinitely.
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 1000; t += 33) pipeline.update(pose(t));
    let lostAt: number | undefined;
    for (let t = 1033; t <= 4000; t += 33) {
      const state = pipeline.update(collapsed(t)).controls.trackingState;
      if (lostAt === undefined) {
        if (state === 'lost') lostAt = t;
      } else {
        expect(state).toBe('lost');
      }
    }
    expect(lostAt).toBeDefined();
    const lastUsableAt = 990;
    expect(lostAt!).toBeGreaterThanOrEqual(lastUsableAt + LOST_AFTER_MS);
    expect(lostAt!).toBeLessThan(lastUsableAt + LOST_AFTER_MS + 33);
    // Recovery requires 3 consecutive usable poses (an intervening collapsed pose resets the count).
    expect(pipeline.update(pose(4033)).controls.trackingState).toBe('degraded');
    expect(pipeline.update(pose(4066)).controls.trackingState).toBe('degraded');
    expect(pipeline.update(collapsed(4099)).controls.trackingState).toBe('degraded');
    expect(pipeline.update(pose(4132)).controls.trackingState).toBe('degraded');
    expect(pipeline.update(pose(4165)).controls.trackingState).toBe('degraded');
    expect(pipeline.update(pose(4198)).controls.trackingState).toBe('tracked');
  });

  it('returns neutral still locomotion and zero speed on the exact lost transition frame', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 3000; t += 33) pipeline.update(runningFrame(t));
    const lost = pipeline.update({ ...pose(3900), landmarks: [], worldLandmarks: [] });
    expect(lost.controls.trackingState).toBe('lost');
    expect(lost.controls.sprintSpeed01).toBe(0);
    expect(lost.controls.cadenceSpm).toBe(0);
    expect(lost.locomotion.gait).toBe('still');
    expect(lost.locomotion.intensity01).toBe(0);
  });

  it('does not bypass the 3-frame confirmation wait when one hip is hidden', () => {
    const pipeline = new RunPipeline();
    const first = pipeline.update(pose(0, { hiddenLandmarks: [24] }));
    expect(first.controls.trackingState).toBe('degraded');
    expect(first.locomotion.visibility.torso01).toBe(0);
  });

  it('fades coasted sprintSpeed01 smoothly across a short hole and stops after 600 ms', () => {
    const pipeline = new RunPipeline();
    let lastTrackedSpeed = 0;
    for (let t = 0; t <= 3000; t += 33) lastTrackedSpeed = pipeline.update(runningFrame(t)).controls.sprintSpeed01;
    const at150 = pipeline.update(pose(3120, { hiddenLandmarks: [11, 12] })).controls;
    const at650 = pipeline.update(pose(3620, { hiddenLandmarks: [11, 12] })).controls;
    expect(at150.trackingState).toBe('degraded');
    expect(at150.sprintSpeed01).toBeCloseTo(lastTrackedSpeed * 0.5, 2);
    expect(at650.trackingState).toBe('degraded');
    expect(at650.sprintSpeed01).toBe(0);
  });
});

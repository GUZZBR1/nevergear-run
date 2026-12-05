import { describe, expect, it } from 'vitest';
import { LocomotionAnalyzer } from '../src/detector/locomotion.ts';
import { TorsoVerticalChannel } from '../src/detector/torsoVertical.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function harness() {
  const channel = new TorsoVerticalChannel();
  const analyzer = new LocomotionAnalyzer();
  return {
    feed(snapshot: ReturnType<typeof pose>) {
      return analyzer.update(channel.update(snapshot), snapshot, snapshot.timestampMs).reading;
    },
  };
}

function walkingFrame(t: number, spm = 110) {
  const stepHz = spm / 60;
  const strideHz = stepHz / 2;
  return poseWithHipBounce(
    t,
    0.0015 * Math.sin((2 * Math.PI * stepHz * t) / 1000),
    undefined,
    0.018 * Math.sin((2 * Math.PI * strideHz * t) / 1000),
  );
}

function runningFrame(t: number, spm = 175) {
  const hz = spm / 60;
  return poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * hz * t) / 1000));
}

function drive(frameAt: (t: number) => ReturnType<typeof pose>, seconds = 6, stepMs = 33) {
  const h = harness();
  const readings = [];
  for (let t = 0; t <= seconds * 1000; t += stepMs) readings.push({ t, ...h.feed(frameAt(t)) });
  return readings;
}

describe('locomotion analyzer', () => {
  it('classifies walking below running intensity and running at running cadence', () => {
    const walk = drive((t) => walkingFrame(t));
    const run = drive((t) => runningFrame(t));
    const settledWalk = walk.at(-1)!;
    const settledRun = run.at(-1)!;
    expect(settledWalk.gait).toBe('walk');
    expect(settledRun.gait).toBe('run');
    expect(settledRun.cadenceSpm).toBeGreaterThan(145);
    expect(settledRun.intensity01).toBeGreaterThan(0.55);
    expect(settledWalk.intensity01).toBeLessThan(settledRun.intensity01);
    expect(settledWalk.cadenceSpm).toBeGreaterThan(100);
    expect(settledWalk.cadenceSpm).toBeLessThan(120);
  });

  it('settles a still player to zero intensity', () => {
    const readings = drive((t) => pose(t), 3);
    expect(readings.at(-1)!.gait).toBe('still');
    expect(readings.at(-1)!.intensity01).toBe(0);
  });

  it('does not turn arm waving without locomotion evidence into running', () => {
    const readings = drive((t) => pose(t, { wristVertical: 0.4 * Math.sin((2 * Math.PI * 2.8 * t) / 1000) }), 5);
    expect(readings.at(-1)!.gait).not.toBe('run');
    expect(readings.at(-1)!.intensity01).toBe(0);
  });

  it('advances stride phase at approximately measured cadence', () => {
    const h = harness();
    let previous = 0;
    for (let t = 0; t <= 5000; t += 33) previous = h.feed(runningFrame(t, 150)).stepPhaseRad;
    const start = previous;
    const startAt = 5000;
    for (let t = 5033; t <= 6000; t += 33) previous = h.feed(runningFrame(t, 150)).stepPhaseRad;
    const expected = Math.PI * (150 / 60) * ((6000 - startAt) / 1000);
    expect(previous - start).toBeGreaterThan(expected * 0.75);
    expect(previous - start).toBeLessThan(expected * 1.35);
  });

  it('does not flap out of run on a brief cadence dip near the transition', () => {
    const h = harness();
    let reading = h.feed(runningFrame(0, 170));
    for (let t = 33; t <= 4500; t += 33) reading = h.feed(runningFrame(t, 170));
    expect(reading!.gait).toBe('run');
    for (let t = 4533; t <= 5000; t += 33) reading = h.feed(runningFrame(t, 132));
    expect(reading!.gait).toBe('run');
  });
  it('returns to still within a second after running actually stops', () => {
    const h = harness();
    let reading = h.feed(runningFrame(0, 170));
    for (let t = 33; t <= 4000; t += 33) reading = h.feed(runningFrame(t, 170));
    expect(reading.gait).toBe('run');
    for (let t = 4033; t <= 5000; t += 33) reading = h.feed(pose(t));
    expect(reading.gait).toBe('still');
  });

  it('clears supportedPace on reset so prior pace does not cap a subsequent session', () => {
    const channel = new TorsoVerticalChannel();
    const analyzer = new LocomotionAnalyzer();
    for (let t = 0; t <= 4000; t += 33) {
      const snap = runningFrame(t, 125);
      analyzer.update(channel.update(snap), snap, snap.timestampMs);
    }
    expect((analyzer as unknown as { supportedPace?: unknown }).supportedPace).toBeDefined();

    analyzer.reset();
    channel.reset();
    expect((analyzer as unknown as { supportedPace?: unknown }).supportedPace).toBeUndefined();
  });
});

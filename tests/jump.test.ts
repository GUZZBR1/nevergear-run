import { describe, expect, it } from 'vitest';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose';

// Image units for the fixture's 0.14-wide shoulders in a 16:9 frame: one shoulder width of rise.
const WIDTH = 0.14 * (1280 / 720);
/** Room above the nose for a real jump: the default fixture starts with the head near the frame top. */
const TORSO_DOWN = 0.15;

function drive(riseSw: (time: number) => number, until = 8000, hipsHidden = false) {
  const pipeline = new RunPipeline();
  const jumps: number[] = [];
  const speeds: { time: number; speed: number; continuousSpeed: number }[] = [];
  for (let time = 0; time <= until; time += 33) {
    const frame = poseWithHipBounce(time, TORSO_DOWN - riseSw(time) * WIDTH);
    const hidden = {
      ...frame,
      landmarks: frame.landmarks.map((point, index) => (index >= 23 ? { ...point, visibility: 0.1 } : point)),
    };
    const result = pipeline.update(hipsHidden ? hidden : frame);
    if (result.events.some((event) => event.type === 'jump')) jumps.push(time);
    speeds.push({ time, speed: result.controls.sprintSpeed01, continuousSpeed: result.continuous.smoothedSpeedMps });
  }
  return { jumps, speeds };
}

const hop = (time: number, at: number, height = 0.7) =>
  time > at && time < at + 500 ? height * Math.sin((Math.PI * (time - at)) / 500) : 0;
const stride = (time: number) => 0.09 * Math.sin((2 * Math.PI * 2.8 * time) / 1000);

describe('jump from the shoulders', () => {
  it.each([false, true])('fires once for each hop (hips hidden: %s)', (hipsHidden) => {
    const { jumps } = drive((time) => hop(time, 2000) + hop(time, 5000), 8000, hipsHidden);
    expect(jumps).toHaveLength(2);
  });

  it.each([550, 700, 900])('counts every hop of a non-stop series, one every %i ms', (period) => {
    const series = (time: number) => {
      const since = time - 2000;
      return since >= 0 && since < 6 * period && since % period < 400
        ? 0.7 * Math.sin((Math.PI * (since % period)) / 400)
        : 0;
    };
    const { jumps, speeds } = drive(series, 2000 + 6 * period + 500);
    expect(jumps).toHaveLength(6);
    expect(speeds.every((s) => s.speed === 0)).toBe(true);
    expect(speeds.every((s) => s.continuousSpeed < 0.2)).toBe(true);
  });

  it('does not fire on a running bounce or on standing', () => {
    expect(drive(stride).jumps).toHaveLength(0);
    expect(drive(() => 0).jumps).toHaveLength(0);
  });

  it('does not corroborate a shoulder rise while the head is cropped', () => {
    const pipeline = new RunPipeline();
    const jumps: number[] = [];
    for (let time = 0; time <= 5000; time += 33) {
      const frame = poseWithHipBounce(time, -hop(time, 2000) * WIDTH);
      const headHidden = {
        ...frame,
        landmarks: frame.landmarks.map((point, index) =>
          index === 0 ? { ...point, visibility: 0, presence: 0 } : point,
        ),
      };
      if (pipeline.update(headHidden).events.some((event) => event.type === 'jump')) jumps.push(time);
    }
    expect(jumps).toHaveLength(0);
  });

  it('fires in the middle of a run, and the runner keeps running through it', () => {
    const { jumps, speeds } = drive((time) => (time > 4000 && time < 4500 ? hop(time, 4000) : stride(time)), 7000);
    expect(jumps).toHaveLength(1);
    expect(speeds.filter((s) => s.time > 2500).every((s) => s.speed > 0)).toBe(true);
    expect(speeds.filter((s) => s.time >= 4000 && s.time <= 6000).every((s) => s.continuousSpeed > 0.5)).toBe(true);
    expect(speeds.filter((s) => s.time >= 5000 && s.time <= 6000).every((s) => s.continuousSpeed > 1)).toBe(true);
  });


  it('keeps the continuous speed when a pose frame drops in the middle of a jump', () => {
    const pipeline = new RunPipeline();
    const speeds: number[] = [];
    for (let time = 0; time <= 6000; time += 33) {
      const rise = time > 4000 && time < 4500 ? hop(time, 4000) : stride(time);
      const frame = poseWithHipBounce(time, TORSO_DOWN - rise * WIDTH);
      const dropped = time === 4290;
      const result = pipeline.update(dropped ? { ...frame, landmarks: [], worldLandmarks: [] } : frame);
      if (time >= 4000) speeds.push(result.continuous.smoothedSpeedMps);
    }
    expect(Math.min(...speeds)).toBeGreaterThan(0.5);
  });

  it.each([550, 700, 900])('counts every hop of a non-stop series, one every %i ms', (period) => {
    const series = (time: number) => {
      const since = time - 2000;
      return since >= 0 && since < 6 * period && since % period < 400
        ? 0.7 * Math.sin((Math.PI * (since % period)) / 400)
        : 0;
    };
    const { jumps, speeds } = drive(series, 2000 + 6 * period + 500);
    expect(jumps).toHaveLength(6);
    expect(speeds.every((s) => s.speed === 0)).toBe(true);
    expect(speeds.every((s) => s.continuousSpeed < 0.2)).toBe(true);
  });

  it('does not fire on a running bounce or on standing', () => {
    expect(drive(stride).jumps).toHaveLength(0);
    expect(drive(() => 0).jumps).toHaveLength(0);
  });

  it('does not corroborate a shoulder rise while the head is cropped', () => {
    const pipeline = new RunPipeline();
    const jumps: number[] = [];
    for (let time = 0; time <= 5000; time += 33) {
      const frame = poseWithHipBounce(time, -hop(time, 2000) * WIDTH);
      const headHidden = {
        ...frame,
        landmarks: frame.landmarks.map((point, index) =>
          index === 0 ? { ...point, visibility: 0, presence: 0 } : point,
        ),
      };
      if (pipeline.update(headHidden).events.some((event) => event.type === 'jump')) jumps.push(time);
    }
    expect(jumps).toHaveLength(0);
  });

  it('fires in the middle of a run, and the runner keeps running through it', () => {
    const { jumps, speeds } = drive((time) => (time > 4000 && time < 4500 ? hop(time, 4000) : stride(time)), 7000);
    expect(jumps).toHaveLength(1);
    expect(speeds.filter((s) => s.time > 2500).every((s) => s.speed > 0)).toBe(true);
    expect(speeds.filter((s) => s.time >= 4000 && s.time <= 6000).every((s) => s.continuousSpeed > 0.5)).toBe(true);
    expect(speeds.filter((s) => s.time >= 5000 && s.time <= 6000).every((s) => s.continuousSpeed > 1)).toBe(true);
  });


  it('keeps the continuous speed when a pose frame drops in the middle of a jump', () => {
    const pipeline = new RunPipeline();
    const speeds: number[] = [];
    for (let time = 0; time <= 6000; time += 33) {
      const rise = time > 4000 && time < 4500 ? hop(time, 4000) : stride(time);
      const frame = poseWithHipBounce(time, TORSO_DOWN - rise * WIDTH);
      const dropped = time === 4290;
      const result = pipeline.update(dropped ? { ...frame, landmarks: [], worldLandmarks: [] } : frame);
      if (time >= 4000) speeds.push(result.continuous.smoothedSpeedMps);
    }
    expect(Math.min(...speeds)).toBeGreaterThan(0.5);
  });

  it.each([300, 340])('does not read non-stop hops as running when %i ms camera hitches recur', (gapMs) => {
    const pipeline = new RunPipeline();
    let maxSpeed = 0;
    for (let time = 0, frame = 1; time <= 12000; time += frame++ % 8 === 0 ? gapMs : 33) {
      const since = time - 2000;
      const rise = since >= 0 && since % 550 < 400 ? 0.7 * Math.sin((Math.PI * (since % 550)) / 400) : 0;
      const result = pipeline.update(poseWithHipBounce(time, TORSO_DOWN - rise * WIDTH));
      if (time > 4000) maxSpeed = Math.max(maxSpeed, result.continuous.smoothedSpeedMps);
    }
    expect(maxSpeed).toBeLessThan(0.2);
  });

  it.each([550, 700, 900])('does not sustain continuous speed when a run turns into hops every %i ms', (period) => {
    const series = (time: number) => {
      if (time <= 4000) return stride(time);
      const since = time - 4000;
      return since % period < 400 ? 0.7 * Math.sin((Math.PI * (since % period)) / 400) : 0;
    };
    const { speeds } = drive(series, 9000);
    expect(speeds.filter((s) => s.time > 6000).every((s) => s.continuousSpeed < 0.2)).toBe(true);
  });

  it('does not start the runner after a jump from standing, however the landing wobbles', () => {
    const wobble = (time: number) => (time > 2500 && time < 3300 ? stride(time) : 0);
    expect(drive((time) => hop(time, 2000) + wobble(time), 5000).speeds.every((s) => s.speed === 0)).toBe(true);
  });

  it('ignores the legs and arms', () => {
    const pipeline = new RunPipeline();
    for (let time = 0; time <= 3000; time += 33) {
      const frame = pose(time, { kneeLeft: time > 2000 ? 0.5 : 0, wristVertical: time > 2000 ? 0.5 : 0 });
      expect(pipeline.update(frame).events.some((event) => event.type === 'jump')).toBe(false);
    }
  });
});

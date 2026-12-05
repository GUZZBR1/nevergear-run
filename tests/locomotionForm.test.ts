import { describe, expect, it } from 'vitest';
import type { PoseSnapshot } from '../src/detector/types.ts';
import { LocomotionAnalyzer } from '../src/detector/locomotion.ts';
import { TorsoVerticalChannel } from '../src/detector/torsoVertical.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function harness() {
  const channel = new TorsoVerticalChannel();
  const analyzer = new LocomotionAnalyzer();
  return {
    feed(snapshot: PoseSnapshot) {
      return analyzer.update(channel.update(snapshot), snapshot, snapshot.timestampMs).reading;
    },
  };
}

function drive(frameAt: (t: number) => PoseSnapshot, seconds = 3) {
  const h = harness();
  const readings = [];
  for (let t = 0; t <= seconds * 1000; t += 33) readings.push(h.feed(frameAt(t)));
  return readings;
}

function withArmGeometry(snapshot: PoseSnapshot, bent: boolean): PoseSnapshot {
  const world = snapshot.worldLandmarks.map((point) => ({ ...point }));
  for (const side of [11, 12] as const) {
    const mirror = side === 11 ? 1 : -1;
    const shoulder = world[side]!;
    const elbowIndex = side === 11 ? 13 : 14;
    const wristIndex = side === 11 ? 15 : 16;
    world[elbowIndex] = { x: shoulder.x, y: shoulder.y + 0.3, z: shoulder.z, visibility: 0.95, presence: 0.95 };
    world[wristIndex] = bent
      ? { x: shoulder.x, y: shoulder.y + 0.3, z: shoulder.z + mirror * 0.25, visibility: 0.95, presence: 0.95 }
      : { x: shoulder.x, y: shoulder.y + 0.6, z: shoulder.z, visibility: 0.95, presence: 0.95 };
  }
  return { ...snapshot, worldLandmarks: world };
}

describe('locomotion form measurement', () => {
  it('measures vertical bounce above a still torso', () => {
    const moving = drive((t) => poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * 2.5 * t) / 1000)));
    const still = drive((t) => pose(t));
    expect(moving.at(-1)!.form.verticalBounce01).toBeGreaterThan(0.5);
    expect(still.at(-1)!.form.verticalBounce01).toBeLessThan(0.1);
  });

  it('measures arm swing independently from torso bounce', () => {
    const swinging = drive((t) => pose(t, { wristVertical: 0.25 * Math.sin((2 * Math.PI * 2.5 * t) / 1000) }));
    const still = drive((t) => pose(t));
    expect(swinging.at(-1)!.form.armSwing01).toBeGreaterThan(0.35);
    expect(still.at(-1)!.form.armSwing01).toBeLessThan(0.1);
    expect(swinging.at(-1)!.visibility.arms01).toBeGreaterThan(0.5);
  });

  it('measures confident alternating knees and drops them when hidden', () => {
    const visible = drive((t) => {
      const lift = 0.16 * Math.sin((2 * Math.PI * 1.4 * t) / 1000);
      return pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
    });
    expect(visible.at(-1)!.form.kneeLift01).toBeGreaterThan(0.3);
    expect(visible.at(-1)!.visibility.legs01).toBeGreaterThan(0.5);

    const hidden = drive((t) => {
      const lift = 0.16 * Math.sin((2 * Math.PI * 1.4 * t) / 1000);
      return pose(t, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift), hiddenLandmarks: [25, 26] });
    });
    expect(hidden.at(-1)!.form.kneeLift01).toBe(0);
    expect(hidden.at(-1)!.visibility.legs01).toBe(0);
  });

  it('distinguishes bent elbows from straight elbows', () => {
    const bent = drive((t) => withArmGeometry(pose(t), true));
    const straight = drive((t) => withArmGeometry(pose(t), false));
    expect(bent.at(-1)!.form.elbowBend01).toBeGreaterThan(0.6);
    expect(straight.at(-1)!.form.elbowBend01).toBeLessThan(0.2);
  });

  it('measures signed torso twist and keeps every form value finite', () => {
    const twisted = drive((t) => {
      const snapshot = pose(t);
      const world = snapshot.worldLandmarks.map((point) => ({ ...point }));
      world[11] = { ...world[11]!, z: 0.12 };
      world[12] = { ...world[12]!, z: -0.12 };
      return { ...snapshot, worldLandmarks: world };
    });
    const last = twisted.at(-1)!;
    expect(Math.abs(last.form.torsoTwist)).toBeGreaterThan(0.4);
    for (const [key, value] of Object.entries(last.form))
      if (key !== 'visibility') expect(Number.isFinite(value)).toBe(true);
  });

  it('does not spike armSwing01 when wrist visibility flickers on a stationary player', () => {
    const readings = drive((t) => {
      const base = pose(t);
      const hideWrist = Math.floor(t / 100) % 2 === 0;
      const landmarks = base.landmarks.map((point, index) => {
        if (index === 13) return { ...point, x: 0.4, y: 0.3, visibility: 0.9, presence: 0.9 };
        if (index === 14) return { ...point, x: 0.6, y: 0.3, visibility: 0.9, presence: 0.9 };
        if (index === 15)
          return { ...point, x: 0.39, y: 0.48, visibility: hideWrist ? 0.1 : 0.9, presence: hideWrist ? 0.1 : 0.9 };
        if (index === 16)
          return { ...point, x: 0.61, y: 0.48, visibility: hideWrist ? 0.1 : 0.9, presence: hideWrist ? 0.1 : 0.9 };
        return point;
      });
      return { ...base, landmarks };
    }, 2);
    expect(readings.at(-1)!.form.armSwing01).toBe(0);
  });
});

import { describe, expect, it } from 'vitest';
import { lapDelta } from '../src/trail/math.ts';
import { RIVALS, rivalStep } from '../src/trail/rivals.ts';
import type { Course, TrailEvent } from '../src/trail/types.ts';
import { CHEER_RANGE, TrailWorld, WINDOW_AHEAD, WINDOW_BEHIND, type TrailOptions } from '../src/trail/world.ts';

const flat: Course = { length: 600, gradeAt: () => 0, narrowAt: () => false };
const make = (options: Partial<TrailOptions> = {}) => new TrailWorld({ course: flat, goal: 600, ...options });

function play(world: TrailWorld, seconds: number, speed: number, lane = 0, each?: (distance: number) => void) {
  const events: TrailEvent[] = [];
  let distance = 0;
  for (let t = 0; t < seconds; t += 0.1) {
    distance += speed * 0.1;
    events.push(...world.update(0.1, { distance, lane, speed }));
    each?.(distance);
  }
  return events;
}

const rival = (name: string) => RIVALS.find((r) => r.name === name)!;
const speedOn = (name: string, grade: number, stamina01 = 1, progress01 = 0.5) =>
  rivalStep(rival(name), { speed: 3, stamina01, gait: 'run' }, { grade, progress01, referenceSpeed: 3, pull: 1 }, 20);

describe('rival decisions', () => {
  it('lets the climber win the climbs and the descender the descents', () => {
    expect(speedOn('Bia', 0.1).speed).toBeGreaterThan(speedOn('Caio', 0.1).speed);
    expect(speedOn('Caio', -0.12).speed).toBeGreaterThan(speedOn('Bia', -0.12).speed);
  });

  it('walks a steep climb only when tired, and slows when spent', () => {
    expect(speedOn('Lia', 0.18, 1).gait).toBe('run');
    expect(speedOn('Lia', 0.18, 0.3).gait).toBe('hike');
    expect(speedOn('Lia', 0, 0).speed).toBeLessThan(speedOn('Lia', 0, 1).speed);
  });
});

describe('TrailWorld', () => {
  it('is the same race for the same seed, whatever the frame size', () => {
    const run = () => {
      const world = make({ seed: 7 });
      play(world, 60, 3);
      return world.npcs;
    };
    expect(run()).toEqual(run());
    const coarse = make({ joggers: 0, oncoming: 0, catchUp: 0 });
    const fine = make({ joggers: 0, oncoming: 0, catchUp: 0 });
    coarse.update(5, { distance: 0, lane: 0, speed: 0 });
    for (let i = 0; i < 100; i += 1) fine.update(0.05, { distance: 0, lane: 0, speed: 0 });
    coarse.npcs.forEach((npc, i) => expect(npc.distance).toBeCloseTo(fine.npcs[i]!.distance, 6));
  });

  it('keeps ambient runners around the player and never recycles rivals', () => {
    const world = make({ goal: 3000 });
    play(world, 400, 4, 0, (distance) => {
      for (const npc of world.npcs) {
        if (npc.role === 'spectator') continue;
        if (npc.role === 'rival') expect(npc.generation).toBe(0);
        else {
          expect(npc.distance - distance).toBeGreaterThanOrEqual(-WINDOW_BEHIND - 1);
          expect(npc.distance - distance).toBeLessThanOrEqual(WINDOW_AHEAD + 1);
        }
      }
    });
    expect(world.npcs.some((npc) => npc.generation > 0)).toBe(true);
  });

  it('moves a runner aside instead of running through the player', () => {
    const world = make({ rivals: [], joggers: 1, oncoming: 0 });
    let closest = Infinity;
    let touching = 0;
    play(world, 200, 4, 0, (distance) => {
      const npc = world.npcs[0]!;
      const along = Math.abs(lapDelta(distance, npc.distance, 600));
      if (along < 0.5) {
        closest = Math.min(closest, Math.abs(npc.lane));
        if (Math.abs(npc.lane) < 0.5) touching += 1;
      }
    });
    expect(closest).toBeLessThan(Infinity);
    expect(touching).toBe(0);
  });

  it('queues rivals on single track until patience runs out', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.5 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      rivals: [slow, fast],
      joggers: 0,
      oncoming: 0,
      catchUp: 0,
    });
    const gap = () => world.npcs[0]!.distance - world.npcs[1]!.distance;
    play(world, 3, 0);
    expect(gap()).toBeGreaterThan(0);
    play(world, 20, 0);
    expect(gap()).toBeLessThan(0);
  });

  it('fills the trail by default', () => {
    const count = (role: string) => make().npcs.filter((npc) => npc.role === role).length;
    expect([count('rival'), count('jogger'), count('oncoming'), count('spectator')]).toEqual([15, 16, 10, 24]);
    expect(new Set(RIVALS.map((r) => r.name)).size).toBe(RIVALS.length);
  });

  it('cheers only nearby', () => {
    const world = make({ rivals: [], joggers: 0, oncoming: 0, spectators: [100] });
    play(world, 1, 3, 0, (distance) => {
      expect(world.npcs[0]!.gait).toBe(Math.abs(100 - distance) < CHEER_RANGE ? 'cheer' : 'idle');
    });
    play(world, 30, 3, 0, (distance) => {
      expect(world.npcs[0]!.gait).toBe(Math.abs(lapDelta(distance, 100, 600)) < CHEER_RANGE ? 'cheer' : 'idle');
    });
  });

  it('finishes everyone, in order of time, and reports passes', () => {
    const world = make();
    const events = play(world, 400, 3);
    const standings = world.standings();
    expect(standings).toHaveLength(RIVALS.length + 1);
    const times = standings.map((entry) => entry.finishS!);
    expect(times.every(Number.isFinite)).toBe(true);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(RIVALS.length + 1);
    expect(events.some((e) => e.type === 'overtook' || e.type === 'overtaken')).toBe(true);
  });
});

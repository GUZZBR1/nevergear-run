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

const hilly: Course = {
  length: 600,
  gradeAt: (s) => (s < 150 ? 0 : s < 250 ? 0.16 : s < 350 ? -0.12 : s < 450 ? 0.05 : -0.02),
  narrowAt: (s) => s >= 180 && s < 300,
};

/** Runs the hilly race at a steady pace, handing every frame to `each`. */
function race(fps: number, speed: number, each?: (world: TrailWorld, events: TrailEvent[], timeS: number) => void) {
  const world = new TrailWorld({ course: hilly, goal: 600 });
  for (let frame = 1; frame <= 320 * fps; frame += 1) {
    const timeS = frame / fps;
    const events = world.update(1 / fps, { distance: speed * timeS, lane: 0, speed });
    each?.(world, events, timeS);
  }
  return world;
}

describe('review findings', () => {
  it('gives the same result at 30 and 60 frames per second', () => {
    for (const speed of [2.8, 3.2]) {
      const slow = race(30, speed).standings();
      const fast = race(60, speed).standings();
      expect(slow.map((e) => e.id)).toEqual(fast.map((e) => e.id));
      expect(slow.every((entry) => entry.finishS !== undefined)).toBe(true);
      slow.forEach((entry, i) => expect(entry.finishS).toBeCloseTo(fast[i]!.finishS!, 4));
    }
  }, 30_000); // Four whole races.

  it('reports no pass once either runner has finished', () => {
    const finished = new Map<string, number>();
    const late: string[] = [];
    race(60, 2.8, (_world, events, timeS) => {
      for (const event of events) if (event.type === 'finish') finished.set(event.id, event.timeS);
      for (const event of events)
        if (event.type === 'overtook' || event.type === 'overtaken')
          if (Math.min(finished.get(event.id) ?? Infinity, finished.get('player') ?? Infinity) < timeS - 0.1)
            late.push(`${event.id}@${timeS.toFixed(1)}`);
    });
    expect(late).toEqual([]);
  });

  it('does not flicker between walking and running on a long climb', () => {
    let state = { speed: 1.4, stamina01: 0.599, gait: 'run' as 'run' | 'hike' | 'idle' | 'cheer' };
    let changes = 0;
    for (let i = 0; i < 600; i += 1) {
      const next = rivalStep(rival('Lia'), state, { grade: 0.16, progress01: 0.5, referenceSpeed: 3, pull: 1 }, 0.05);
      if (next.gait !== state.gait) changes += 1;
      state = next;
    }
    // Half a minute: each walk or run now lasts several seconds.
    expect(changes).toBeLessThanOrEqual(6);
  });

  it('lets rivals pass on single track only with room between them', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.5 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      // The first and third start in the same lane.
      rivals: [slow, { ...slow, name: 'other', pace: 0.2 }, fast],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    let passes = 0;
    let wasAhead = true;
    play(world, 30, 0, 0, () => {
      const [a, , b] = world.npcs;
      const ahead = a!.distance > b!.distance;
      if (ahead !== wasAhead) {
        passes += 1;
        expect(Math.abs(a!.lane - b!.lane)).toBeGreaterThanOrEqual(0.95);
      }
      wasAhead = ahead;
    });
    expect(passes).toBe(1);
  });

  it('keeps room across the trail in every pass on the narrow part of the course', () => {
    const before = new Map<string, number>();
    const tight: string[] = [];
    let passes = 0;
    race(30, 2.8, (world, _events, timeS) => {
      const rivals = world.npcs.filter((n) => n.role === 'rival' && n.finishS === undefined);
      for (const a of rivals)
        for (const b of rivals) {
          if (a.id >= b.id) continue;
          const key = `${a.id}/${b.id}`;
          const gap = a.distance - b.distance;
          if ((before.get(key) ?? gap) * gap < 0 && hilly.narrowAt(a.s)) {
            passes += 1;
            if (Math.abs(a.lane - b.lane) < 0.95) tight.push(`${key}@${timeS.toFixed(1)}`);
          }
          before.set(key, gap);
        }
    });
    expect(passes).toBeGreaterThan(0);
    expect(tight).toEqual([]);
  });

  it('keeps runners going opposite ways apart', () => {
    const hits: string[] = [];
    let meetings = 0;
    const appeared = new Map<string, { generation: number; timeS: number }>();
    race(30, 2.8, (world, _events, timeS) => {
      const npcs = world.npcs;
      for (const n of npcs)
        if (appeared.get(n.id)?.generation !== n.generation) appeared.set(n.id, { generation: n.generation, timeS });
      const settled = (id: string) => timeS - appeared.get(id)!.timeS > 3;
      for (const coming of npcs.filter((n) => n.role === 'oncoming'))
        for (const other of npcs.filter((n) => n.role === 'jogger' || n.role === 'rival'))
          if (settled(coming.id) && settled(other.id) && Math.abs(lapDelta(coming.distance, other.distance, 600)) < 0.5) {
            meetings += 1;
            if (Math.abs(coming.lane - other.lane) < 0.8) hits.push(`${coming.id}/${other.id}@${timeS.toFixed(1)}`);
          }
    });
    expect(meetings).toBeGreaterThan(20);
    expect(hits).toEqual([]);
  });

  it('reports the speed a queued runner really moves at', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.1 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      rivals: [slow, fast],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    let held = 0;
    let before = world.npcs[1]!.distance;
    play(world, 6, 0, 0, () => {
      const npc = world.npcs[1]!;
      const moved = (npc.distance - before) / 0.1;
      if (moved < 0.35) {
        held += 1;
        expect(npc.speed).toBeLessThan(0.7);
      }
      before = npc.distance;
    });
    expect(held).toBeGreaterThan(5);
  });
});

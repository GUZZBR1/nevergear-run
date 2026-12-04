import { approach, clamp, lapDelta, seeded, wrap } from './math.ts';
import { RIVALS, rivalStep, type RivalProfile } from './rivals.ts';
import type { Course, Npc, PlayerState, TrailEvent } from './types.ts';

export interface TrailOptions {
  course: Course;
  /** Race distance in metres; may be several laps. */
  goal: number;
  seed?: number;
  /** The player's comfortable running speed in m/s: rivals are paced against it. */
  referenceSpeed?: number;
  rivals?: readonly RivalProfile[];
  joggers?: number;
  oncoming?: number;
  /** Lap positions of the people cheering beside the trail; spread evenly when left out. */
  spectators?: readonly number[];
  /** Largest speed change used to keep rivals near the player; 0 turns it off. */
  catchUp?: number;
}

export const WINDOW_BEHIND = 30;
export const WINDOW_AHEAD = 200;
export const CHEER_RANGE = 25;
const STEP_S = 0.05;
const HALF_WIDTH = 2.5;
const NARROW_HALF_WIDTH = 0.9;
/** Runners closer than this along the trail and across it have to move aside. */
const NEAR_M = 4;
const BODY_M = 1;
const SIDESTEP_M = 1.4;
const FOLLOW_GAP_M = 1.2;
/** Stuck this long on single track, the runner ahead lets the one behind through. */
const PATIENCE_S = 4;
const SPECTATOR_LANE = 3.5;
const JOGGERS = 16;
const ONCOMING = 10;
const SPECTATORS = 24;

interface Runner extends Npc {
  home: number;
  profile?: RivalProfile;
  blockedS: number;
  /** Whether it was ahead of the player at the last look. */
  ahead: boolean;
}

export interface Standing {
  id: string;
  place: number;
  distance: number;
  finishS?: number;
}

/**
 * Everyone on the trail except the player, as three numbers each: distance, lane and speed. No
 * physics and no drawing. The player is never blocked or pushed: the others move out of the way.
 */
export class TrailWorld {
  private readonly runners: Runner[] = [];
  private readonly random: () => number;
  private readonly course: Course;
  private readonly goal: number;
  private readonly referenceSpeed: number;
  private readonly catchUp: number;
  private timeS = 0;
  private player: PlayerState = { distance: 0, lane: 0, speed: 0 };
  private playerFinishS?: number;

  constructor(options: TrailOptions) {
    this.course = options.course;
    this.goal = options.goal;
    this.referenceSpeed = options.referenceSpeed ?? 3;
    this.catchUp = options.catchUp ?? 0.06;
    this.random = seeded(options.seed ?? 1);
    (options.rivals ?? RIVALS).forEach((profile, i) => {
      // A starting grid: two abreast, just around the player.
      const runner = this.create(`rival-${i}`, 'rival', 1.5 - Math.floor(i / 2) * 1.5, i % 2 ? 1.2 : -1.2);
      runner.name = profile.name;
      runner.profile = profile;
    });
    for (let i = 0; i < (options.joggers ?? JOGGERS); i += 1) {
      const runner = this.create(`jogger-${i}`, 'jogger', this.between(20, this.ahead()), this.between(-1.5, 1.5));
      runner.speed = this.pace('jogger');
    }
    for (let i = 0; i < (options.oncoming ?? ONCOMING); i += 1) {
      // Oncoming runners keep to the outer lanes.
      const lane = (i % 2 ? 1 : -1) * this.between(1.8, HALF_WIDTH);
      const runner = this.create(`oncoming-${i}`, 'oncoming', this.between(40, this.ahead()), lane);
      runner.speed = this.pace('oncoming');
    }
    const spectators =
      options.spectators ?? Array.from({ length: SPECTATORS }, (_, i) => ((i + 0.5) * this.course.length) / SPECTATORS);
    spectators.forEach((s, i) => {
      const runner = this.create(`spectator-${i}`, 'spectator', s, i % 2 ? SPECTATOR_LANE : -SPECTATOR_LANE);
      runner.gait = 'idle';
    });
  }

  get npcs(): readonly Npc[] {
    return this.runners.map(({ home, profile, blockedS, ahead, ...npc }) => ({ ...npc }));
  }

  /** Advances the world by `dt` seconds to where the player now is. */
  update(dt: number, player: PlayerState): TrailEvent[] {
    const events: TrailEvent[] = [];
    if (!(dt > 0)) return events;
    const from = this.player;
    const steps = Math.ceil(dt / STEP_S);
    for (let i = 1; i <= steps; i += 1) {
      const share = i / steps;
      this.step(
        dt / steps,
        { ...player, distance: from.distance + (player.distance - from.distance) * share },
        events,
      );
    }
    this.player = { ...player };
    return events;
  }

  /** The race order: finishers by time, then everyone else by distance covered. */
  standings(): Standing[] {
    const entries = [
      { id: 'player', distance: this.player.distance, finishS: this.playerFinishS },
      ...this.runners.filter((r) => r.role === 'rival'),
    ];
    return entries
      .sort((a, b) => (a.finishS ?? Infinity) - (b.finishS ?? Infinity) || b.distance - a.distance)
      .map(({ id, distance, finishS }, i) => ({ id, distance, finishS, place: i + 1 }));
  }

  private step(dt: number, player: PlayerState, events: TrailEvent[]): void {
    const before = this.player.distance;
    this.player = player;
    this.timeS += dt;
    if (this.playerFinishS === undefined && player.distance >= this.goal) {
      this.playerFinishS = this.timeAtLine(before, player.distance, dt);
      events.push({ type: 'finish', id: 'player', timeS: this.playerFinishS });
    }
    // Front to back, so a follower is held against where its leader is now.
    const order = [...this.runners].sort((a, b) => b.distance - a.distance);
    for (const runner of order) {
      if (runner.role === 'spectator') {
        runner.gait = Math.abs(lapDelta(player.distance, runner.s, this.course.length)) < CHEER_RANGE ? 'cheer' : 'idle';
        continue;
      }
      const previous = runner.distance;
      if (runner.profile) this.race(runner, runner.profile, dt, events);
      else {
        runner.distance += runner.speed * dt;
        this.recycle(runner);
      }
      runner.s = wrap(runner.distance, this.course.length);
      this.steer(runner, dt);
      if (runner.profile) this.compare(runner, previous, events);
    }
  }

  private race(runner: Runner, profile: RivalProfile, dt: number, events: TrailEvent[]): void {
    const previous = runner.distance;
    if (runner.finishS !== undefined) {
      runner.speed = approach(runner.speed, 0, dt, 1.5);
      runner.distance += runner.speed * dt;
      if (runner.speed < 0.2) runner.gait = 'idle';
      return;
    }
    const gap = clamp((runner.distance - this.player.distance) / 60, -1, 1);
    const next = rivalStep(
      profile,
      runner,
      {
        grade: this.course.gradeAt(runner.s),
        progress01: runner.distance / this.goal,
        referenceSpeed: this.referenceSpeed,
        pull: 1 - gap * this.catchUp,
      },
      dt,
    );
    Object.assign(runner, next);
    let distance = runner.distance + runner.speed * dt;

    const leader = this.course.narrowAt(runner.s) ? this.leaderOf(runner) : undefined;
    if (leader && distance > leader.distance - FOLLOW_GAP_M && runner.blockedS < PATIENCE_S) {
      runner.blockedS += dt;
      distance = Math.max(runner.distance, leader.distance - FOLLOW_GAP_M);
    } else if (!leader) runner.blockedS = 0;
    runner.distance = distance;

    if (distance >= this.goal) {
      runner.finishS = this.timeAtLine(previous, distance, dt);
      events.push({ type: 'finish', id: runner.id, timeS: runner.finishS });
    }
  }

  /** The nearest rival just ahead on the trail. */
  private leaderOf(runner: Runner): Runner | undefined {
    let leader: Runner | undefined;
    for (const other of this.runners) {
      const gap = other.distance - runner.distance;
      if (other !== runner && other.profile && other.finishS === undefined && gap > 0 && gap < NEAR_M)
        if (!leader || other.distance < leader.distance) leader = other;
    }
    return leader;
  }

  private steer(runner: Runner, dt: number): void {
    const narrow = this.course.narrowAt(runner.s);
    const half = narrow ? NARROW_HALF_WIDTH : HALF_WIDTH;
    let target = clamp(runner.home, -half, half);
    const nearPlayer = Math.abs(lapDelta(this.player.distance, runner.distance, this.course.length)) < NEAR_M;
    // Step round whoever is slower just ahead; the player comes first.
    const obstacle =
      nearPlayer && Math.abs(target - this.player.lane) < BODY_M
        ? this.player.lane
        : this.runners.find((other) => {
            const gap = other.distance - runner.distance;
            return other.role === runner.role && gap > 0 && gap < NEAR_M && Math.abs(other.lane - target) < BODY_M;
          })?.lane;
    if (obstacle !== undefined) {
      const side = target >= obstacle ? 1 : -1;
      const wanted = obstacle + side * SIDESTEP_M;
      target = Math.abs(wanted) <= half ? wanted : clamp(obstacle - side * SIDESTEP_M, -half, half);
    }
    runner.lane = approach(runner.lane, target, dt, 0.35);
  }

  private compare(runner: Runner, previous: number, events: TrailEvent[]): void {
    const ahead = runner.distance > this.player.distance;
    // Only a change while moving counts, not the order on the starting grid.
    if (ahead !== runner.ahead && (this.player.speed > 0 || runner.distance > previous))
      events.push({ type: ahead ? 'overtaken' : 'overtook', id: runner.id });
    runner.ahead = ahead;
  }

  /** Keeps the ambient runners in a window around the player instead of filling the whole map. */
  private recycle(runner: Runner): void {
    const relative = runner.distance - this.player.distance;
    const ahead = this.ahead();
    if (relative >= -WINDOW_BEHIND && relative <= ahead) return;
    const role = runner.role === 'oncoming' ? 'oncoming' : 'jogger';
    // Left behind: back in at the far end. Ran off ahead: back in behind the camera.
    const next = relative < 0 ? this.between(ahead * 0.6, ahead) : -WINDOW_BEHIND;
    runner.distance = this.player.distance + next;
    runner.speed = this.pace(role);
    if (role === 'jogger') runner.home = this.between(-1.5, 1.5);
    runner.lane = runner.home;
    runner.generation += 1;
  }

  /** On a short lap the window shrinks, so nobody appears on top of the player from behind. */
  private ahead(): number {
    return Math.min(WINDOW_AHEAD, this.course.length - WINDOW_BEHIND);
  }

  private pace(role: 'jogger' | 'oncoming'): number {
    return role === 'jogger'
      ? this.referenceSpeed * this.between(0.55, 1.05)
      : -this.referenceSpeed * this.between(0.6, 0.9);
  }

  private timeAtLine(previous: number, distance: number, dt: number): number {
    const share = distance > previous ? (this.goal - previous) / (distance - previous) : 1;
    return this.timeS - dt * (1 - clamp(share, 0, 1));
  }

  private between(min: number, max: number): number {
    return min + this.random() * (max - min);
  }

  private create(id: string, role: Npc['role'], distance: number, lane: number): Runner {
    const runner: Runner = {
      id,
      role,
      distance,
      s: wrap(distance, this.course.length),
      lane,
      home: lane,
      speed: 0,
      gait: 'run',
      stamina01: 1,
      generation: 0,
      blockedS: 0,
      ahead: distance > 0,
    };
    this.runners.push(runner);
    return runner;
  }
}

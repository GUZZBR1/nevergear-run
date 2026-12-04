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
/** Stuck this long on single track, the runner behind asks the one ahead to make room. */
const PATIENCE_S = 4;
/** Room across the trail needed to go past. */
const CLEARANCE_M = 1;
/** Runners meeting head on start moving over this far apart, and each keeps this far to its right. */
const MEETING_M = 14;
const KEEP_RIGHT_M = 0.9;
/** An oncoming runner this close to two rivals side by side on single track stops and lets them by. */
const WAIT_M = 8;
const SPECTATOR_LANE = 3.5;
const JOGGERS = 16;
const ONCOMING = 10;
const SPECTATORS = 24;

interface Runner extends Npc {
  home: number;
  profile?: RivalProfile;
  blockedS: number;
  /** The rival this one is making room for. */
  yieldingTo?: Runner;
  /** The pace a runner is trying to run; `speed` is what it actually moved at. */
  effort: number;
  /** Where it was one step ago, to draw it between steps. */
  last: { distance: number; lane: number; generation: number };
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
  /** Steps simulated so far, and the time the caller has reached. */
  private steps = 0;
  private clockS = 0;
  /** The player at the last simulated step, and as last reported. */
  private player: PlayerState = { distance: 0, lane: 0, speed: 0 };
  private sample: PlayerState = { distance: 0, lane: 0, speed: 0 };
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
      runner.speed = runner.effort = this.pace('jogger');
    }
    for (let i = 0; i < (options.oncoming ?? ONCOMING); i += 1) {
      // Oncoming runners keep to the outer lanes.
      const lane = (i % 2 ? 1 : -1) * this.between(1.8, HALF_WIDTH);
      const runner = this.create(`oncoming-${i}`, 'oncoming', this.between(40, this.ahead()), lane);
      runner.speed = runner.effort = this.pace('oncoming');
    }
    const spectators =
      options.spectators ?? Array.from({ length: SPECTATORS }, (_, i) => ((i + 0.5) * this.course.length) / SPECTATORS);
    spectators.forEach((s, i) => {
      const runner = this.create(`spectator-${i}`, 'spectator', s, i % 2 ? SPECTATOR_LANE : -SPECTATOR_LANE);
      runner.gait = 'idle';
    });
  }

  /** Everyone, drawn between the last two steps so motion stays smooth at any frame rate. */
  get npcs(): readonly Npc[] {
    const share = clamp(this.clockS / STEP_S - this.steps, 0, 1);
    return this.runners.map(({ home, profile, blockedS, yieldingTo, effort, last, ahead, ...npc }) => {
      if (last.generation !== npc.generation) return npc;
      const distance = last.distance + (npc.distance - last.distance) * share;
      return { ...npc, distance, s: wrap(distance, this.course.length), lane: last.lane + (npc.lane - last.lane) * share };
    });
  }

  /**
   * Advances the world by `dt` seconds to where the player now is. Decisions run on a fixed clock,
   * so the frame rate does not change the race.
   */
  update(dt: number, player: PlayerState): TrailEvent[] {
    const events: TrailEvent[] = [];
    if (!(dt > 0)) return events;
    const startS = this.clockS;
    const from = this.sample;
    this.clockS += dt;
    // The line is timed from the frames as reported, which say more than the resampled steps.
    if (this.playerFinishS === undefined && player.distance >= this.goal) {
      const share = player.distance > from.distance ? (this.goal - from.distance) / (player.distance - from.distance) : 1;
      this.playerFinishS = startS + dt * clamp(share, 0, 1);
      events.push({ type: 'finish', id: 'player', timeS: this.playerFinishS });
    }
    while ((this.steps + 1) * STEP_S <= this.clockS + 1e-9) {
      const share = clamp(((this.steps + 1) * STEP_S - startS) / dt, 0, 1);
      this.step({ ...player, distance: from.distance + (player.distance - from.distance) * share }, events);
    }
    this.sample = { ...player };
    return events;
  }

  /** The race order: finishers by time, then everyone else by distance covered. */
  standings(): Standing[] {
    const entries = [
      { id: 'player', distance: this.sample.distance, finishS: this.playerFinishS },
      ...this.runners.filter((r) => r.role === 'rival'),
    ];
    return entries
      .sort((a, b) => (a.finishS ?? Infinity) - (b.finishS ?? Infinity) || b.distance - a.distance)
      .map(({ id, distance, finishS }, i) => ({ id, distance, finishS, place: i + 1 }));
  }

  private step(player: PlayerState, events: TrailEvent[]): void {
    const dt = STEP_S;
    const before = this.player.distance;
    this.player = player;
    this.steps += 1;
    for (const runner of this.runners)
      runner.last = { distance: runner.distance, lane: runner.lane, generation: runner.generation };
    // Front to back, so a follower is held against where its leader is now.
    const order = [...this.runners].sort((a, b) => b.distance - a.distance);
    for (const runner of order) {
      if (runner.role === 'spectator') {
        runner.gait = Math.abs(lapDelta(player.distance, runner.s, this.course.length)) < CHEER_RANGE ? 'cheer' : 'idle';
        continue;
      }
      const previous = runner.distance;
      // Steer first: a pass has to be judged on the lane it will be made in.
      this.steer(runner, dt);
      if (runner.profile) this.race(runner, runner.profile, events);
      else this.stroll(runner);
      runner.s = wrap(runner.distance, this.course.length);
      if (runner.profile) this.compare(runner, previous, before, events);
    }
  }

  /** Moves an ambient runner; one coming the other way waits while two rivals are side by side. */
  private stroll(runner: Runner): void {
    const waiting =
      runner.role === 'oncoming' &&
      this.runners.some((leader) => {
        const follower = leader.yieldingTo;
        return follower && this.abreast(follower, leader) && [leader, follower].some((r) => this.isJustAhead(runner, r));
      });
    runner.speed = waiting ? 0 : runner.effort;
    runner.gait = waiting ? 'idle' : 'run';
    runner.distance += runner.speed * STEP_S;
    this.recycle(runner);
  }

  /** Whether `other` is in front of an oncoming runner and close enough to make it wait. */
  private isJustAhead(oncoming: Runner, other: Runner): boolean {
    const gap = lapDelta(other.distance, oncoming.distance, this.course.length);
    return gap > 0 && gap < WAIT_M;
  }

  private abreast(follower: Runner, leader: Runner): boolean {
    return (
      this.course.narrowAt(leader.s) &&
      follower.distance > leader.distance - FOLLOW_GAP_M + 1e-6 &&
      follower.distance <= leader.distance + FOLLOW_GAP_M
    );
  }

  private inPass(runner: Runner): boolean {
    return runner.yieldingTo !== undefined || this.runners.some((other) => other.yieldingTo === runner);
  }

  private race(runner: Runner, profile: RivalProfile, events: TrailEvent[]): void {
    const dt = STEP_S;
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
      { speed: runner.effort, stamina01: runner.stamina01, gait: runner.gait },
      {
        grade: this.course.gradeAt(runner.s),
        progress01: runner.distance / this.goal,
        referenceSpeed: this.referenceSpeed,
        pull: 1 - gap * this.catchUp,
      },
      dt,
    );
    runner.effort = next.speed;
    runner.stamina01 = next.stamina01;
    runner.gait = next.gait;
    let distance = previous + runner.effort * dt;

    const leader = this.course.narrowAt(runner.s) ? this.blockerOf(runner) : undefined;
    if (leader && distance > leader.distance - FOLLOW_GAP_M) {
      runner.blockedS += dt;
      // The request stands until the pass is done. Each runner takes part in one pass at a time, and a
      // queue sorts itself from the front: nobody makes room while still stuck behind someone else.
      if (runner.blockedS >= PATIENCE_S && leader.blockedS === 0 && !this.inPass(leader) && !this.inPass(runner))
        leader.yieldingTo = runner;
      distance = Math.max(previous, Math.min(distance, leader.distance - FOLLOW_GAP_M));
    } else if (!leader) runner.blockedS = 0;
    runner.distance = distance;
    runner.speed = (distance - previous) / dt;

    if (distance >= this.goal) {
      runner.finishS = this.timeAtLine(previous, distance);
      events.push({ type: 'finish', id: runner.id, timeS: runner.finishS });
    }
  }

  /** The nearest rival just ahead that has not made room. */
  private blockerOf(runner: Runner): Runner | undefined {
    let blocker: Runner | undefined;
    for (const other of this.runners) {
      const gap = other.distance - runner.distance;
      if (other === runner || !other.profile || other.finishS !== undefined || gap <= 0 || gap >= NEAR_M) continue;
      if (other.yieldingTo === runner && Math.abs(other.lane - runner.lane) >= CLEARANCE_M) {
        // A pass already under way goes on; a new one waits for oncoming runners to get through.
        const oncomingNear = this.runners.some((r) => r.role === 'oncoming' && this.isJustAhead(r, runner));
        if (this.abreast(runner, other) || !oncomingNear) continue;
      }
      if (!blocker || other.distance < blocker.distance) blocker = other;
    }
    return blocker;
  }

  private steer(runner: Runner, dt: number): void {
    const half = this.course.narrowAt(runner.s) ? NARROW_HALF_WIDTH : HALF_WIDTH;
    const direction = runner.role === 'oncoming' ? -1 : 1;
    // How far ahead another runner is, the way this one is facing.
    const gapTo = (other: Runner) => lapDelta(runner.distance, other.distance, this.course.length) * direction;
    const others = this.runners.filter((other) => other !== runner && other.role !== 'spectator');
    const partner = runner.yieldingTo ?? others.find((other) => other.yieldingTo === runner);
    // Side by side on single track the two hold their edges: oncoming runners wait for them.
    const sideBySide =
      partner !== undefined &&
      (runner.yieldingTo ? this.abreast(partner, runner) : this.abreast(runner, partner));
    const meeting = !sideBySide && others.some((other) => {
      const gap = gapTo(other);
      return (other.role === 'oncoming') !== (runner.role === 'oncoming') && gap > -BODY_M && gap < MEETING_M;
    });
    // Meeting someone, everyone keeps to their own right.
    let min = -half;
    let max = half;
    if (meeting && direction > 0) min = Math.min(KEEP_RIGHT_M, half);
    if (direction < 0 && meeting) max = -Math.min(KEEP_RIGHT_M, half);
    let target = clamp(runner.home, min, max);

    // Making room on single track: the leader takes one edge and the follower the other.
    const follower = runner.yieldingTo;
    // Done, off the single track, or the follower dropped out of the queue.
    if (
      follower &&
      (follower.distance > runner.distance + FOLLOW_GAP_M ||
        follower.distance < runner.distance - NEAR_M ||
        follower.finishS !== undefined ||
        !this.course.narrowAt(runner.s))
    )
      runner.yieldingTo = undefined;
    if (partner && (partner.yieldingTo === runner || runner.yieldingTo === partner)) {
      const isLeader = partner === runner.yieldingTo;
      const leaderSide = (isLeader ? runner.lane - partner.lane : partner.lane - runner.lane) >= 0 ? 1 : -1;
      target = clamp((isLeader ? leaderSide : -leaderSide) * half, min, max);
    } else {
      // Step round whoever is slower just ahead.
      const slower = others.find((other) => {
        const gap = gapTo(other);
        return (
          (other.role === 'oncoming') === (runner.role === 'oncoming') &&
          gap > 0 &&
          gap < NEAR_M &&
          Math.abs(other.lane - target) < BODY_M
        );
      });
      if (slower) target = this.beside(target, slower.lane, min, max);
    }
    // The player comes first.
    const toPlayer = lapDelta(runner.distance, this.player.distance, this.course.length) * direction;
    const reach = direction < 0 ? MEETING_M : NEAR_M;
    if (toPlayer > -NEAR_M && toPlayer < reach && Math.abs(target - this.player.lane) < BODY_M) {
      // With someone coming the other way, never cross to their side: step off the trail instead.
      const low = direction < 0 ? -HALF_WIDTH : meeting ? min : -half;
      const high = direction < 0 ? max : meeting ? HALF_WIDTH : half;
      target = this.beside(target, this.player.lane, low, high);
    }
    runner.lane = approach(runner.lane, target, dt, 0.35);
  }

  /** A lane next to an obstacle: on the side already preferred, unless the other has more room. */
  private beside(target: number, obstacle: number, min: number, max: number): number {
    const side = target >= obstacle ? 1 : -1;
    const preferred = clamp(obstacle + side * SIDESTEP_M, min, max);
    const other = clamp(obstacle - side * SIDESTEP_M, min, max);
    return Math.abs(other - obstacle) > Math.abs(preferred - obstacle) + 1e-9 ? other : preferred;
  }

  private compare(runner: Runner, previous: number, playerBefore: number, events: TrailEvent[]): void {
    const was = previous - playerBefore;
    const now = runner.distance - this.player.distance;
    const ahead = now > 0;
    // Only a change while moving counts, not the order on the starting grid.
    if (ahead !== runner.ahead && (this.player.speed > 0 || runner.distance > previous)) {
      // Past the line the order is settled: the crossing has to come before either finish.
      const crossedS = this.timeAtShare(was !== now ? was / (was - now) : 1);
      if (crossedS <= Math.min(runner.finishS ?? Infinity, this.playerFinishS ?? Infinity))
        events.push({ type: ahead ? 'overtaken' : 'overtook', id: runner.id });
    }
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
    runner.effort = runner.speed;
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

  private timeAtLine(previous: number, distance: number): number {
    return this.timeAtShare(distance > previous ? (this.goal - previous) / (distance - previous) : 1);
  }

  /** The time a given share of the way through the current step. */
  private timeAtShare(share: number): number {
    return (this.steps - 1 + clamp(share, 0, 1)) * STEP_S;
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
      effort: 0,
      last: { distance, lane, generation: 0 },
      ahead: distance > 0,
    };
    this.runners.push(runner);
    return runner;
  }
}

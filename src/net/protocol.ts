// What goes over the wire. No dependencies: the relay in Node and the game share it.
import { CHARACTERS, DEFAULT_APPEARANCE, type Appearance } from '../game/characters.ts';

export const SEND_HZ = 15;
/** The game draws six other runners, so the room holds seven. */
export const MAX_REMOTES = 6;
export const MAX_PLAYERS = MAX_REMOTES + 1;
export const RELAY_PATH = '/relay';

export interface RunnerState {
  /** Total metres run. */
  s: number;
  laneOffset: number;
  speed: number;
  dance: boolean;
  /** Said by the runner itself: a rounded distance must never count as crossing the line. */
  finished: boolean;
  /** An `Appearance` packed into one small integer. */
  avatar: number;
}

/** Sent by a client as a bare array, so a state stays well under 80 bytes. */
export type WireState = [number, number, number, 0 | 1, number, 0 | 1];

export type ServerMessage =
  | { t: 'welcome'; id: number; peers: number[] }
  | { t: 'join'; id: number }
  | { t: 'leave'; id: number }
  | { t: 'signal'; from: number; signal: unknown }
  /** The relay saw this runner complete the lap; a lower `order` got there first. `you` marks the receiver. */
  | { t: 'finish'; id: number; order: number; you: boolean }
  | { t: 'state'; id: number; d: WireState };

export const packAppearance = (a: Appearance): number => Math.max(0, CHARACTERS.findIndex(({ id }) => id === a.character));

export const unpackAppearance = (value: number): Appearance => ({
  character: CHARACTERS[value]?.id ?? DEFAULT_APPEARANCE.character,
});

const round = (value: number) => Math.round(value * 100) / 100;

export const encodeState = (state: RunnerState): string =>
  JSON.stringify([
    round(state.s),
    round(state.laneOffset),
    round(state.speed),
    state.dance ? 1 : 0,
    state.avatar,
    state.finished ? 1 : 0,
  ]);

/** Other players are untrusted: anything out of range is dropped. */
export function parseState(value: unknown): WireState | undefined {
  if (!Array.isArray(value) || value.length !== 6 || !value.every((v) => typeof v === 'number' && Number.isFinite(v)))
    return undefined;
  const [s, lane, speed, dance, avatar, finished] = value as number[];
  if (s! < 0 || s! > 1e6 || Math.abs(lane!) > 3 || speed! < 0 || speed! > 12) return undefined;
  if (finished !== 0 && finished !== 1) return undefined;
  if ((dance !== 0 && dance !== 1) || !Number.isInteger(avatar) || avatar! < 0 || avatar! > 511) return undefined;
  return value as WireState;
}

export const decodeState = ([s, laneOffset, speed, dance, avatar, finished]: WireState): RunnerState => ({
  s,
  laneOffset,
  speed,
  dance: dance === 1,
  avatar,
  finished: finished === 1,
});

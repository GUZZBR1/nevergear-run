/**
 * World position in meters, Y up. `yawRad` 0 faces -Z (so +X is to the right) and grows turning left,
 * the same convention as the Web Audio listener default and three.js.
 */
export interface PlayerPose3D {
  x: number;
  y: number;
  z: number;
  yawRad?: number;
}

/** `connectionId` names one connection attempt, so late messages of an older attempt are ignored. */
export type VoiceSignal = { connectionId: string } & (
  | { type: 'offer'; sdp: string }
  | { type: 'answer'; sdp: string }
  | { type: 'ice-candidate'; candidate: RTCIceCandidateInit }
);

export interface ProximityConfig {
  /** Up to this distance the voice plays at full volume. */
  refDistance: number;
  /** From this distance on the volume stops falling. */
  maxDistance: number;
  /** 0 to 1: how much volume is lost at `maxDistance` (1 = silent). */
  rolloffFactor: number;
}

export interface PeersUpdate {
  local: PlayerPose3D;
  /** Every other player that should be in voice range of the session. A peer left out is disconnected. */
  peers: ReadonlyMap<string, PlayerPose3D>;
}

/** What the multiplayer layer has to provide. */
export interface MultiplayerVoiceBridge {
  /** Unique among the players and stable while the bridge lives. */
  readonly localPlayerId: string;
  /** Delivers `signal` to one player over a reliable channel. */
  sendSignal(peerId: string, signal: VoiceSignal): void;
  /** Subscribes to signals addressed to this player. Returns the unsubscribe function. */
  onSignal(handler: (fromPeerId: string, signal: VoiceSignal) => void): () => void;
  /**
   * Subscribes to positions. Must keep firing (at least about once a second) even when nobody moves:
   * stalled connections are retried from here. Returns the unsubscribe function.
   */
  onPeersUpdate(handler: (update: PeersUpdate) => void): () => void;
}

// Carries the proximity voice over the room relay. The relay numbers players; the voice names them with strings.
import type { MultiplayerVoiceBridge, PeersUpdate, PlayerPose3D, VoiceSignal } from '../voice/types.ts';

/** Animation frames stop in a hidden tab; this keeps positions flowing so stalled connections are retried. */
export const TICK_MS = 500;

export interface VoiceRoom {
  /** Undefined until the relay's welcome. */
  readonly id: number | undefined;
  readonly peerIds: Iterable<number>;
  sendSignal(to: number, signal: VoiceSignal): void;
}

export class RelayVoiceBridge implements MultiplayerVoiceBridge {
  private readonly signalHandlers = new Set<(from: string, signal: VoiceSignal) => void>();
  private readonly updateHandlers = new Set<(update: PeersUpdate) => void>();
  private readonly timer = setInterval(() => this.tick(), TICK_MS);
  private readonly room: VoiceRoom;
  /** Where a player's voice comes from; undefined while that runner has no position. */
  private readonly locate: (id: number) => PlayerPose3D | undefined;
  private readonly listener: () => PlayerPose3D;

  constructor(room: VoiceRoom, locate: (id: number) => PlayerPose3D | undefined, listener: () => PlayerPose3D) {
    this.room = room;
    this.locate = locate;
    this.listener = listener;
  }

  get localPlayerId(): string {
    return String(this.room.id ?? '');
  }

  sendSignal(peerId: string, signal: VoiceSignal): void {
    this.room.sendSignal(Number(peerId), signal);
  }

  onSignal(handler: (fromPeerId: string, signal: VoiceSignal) => void): () => void {
    this.signalHandlers.add(handler);
    return () => void this.signalHandlers.delete(handler);
  }

  onPeersUpdate(handler: (update: PeersUpdate) => void): () => void {
    this.updateHandlers.add(handler);
    return () => void this.updateHandlers.delete(handler);
  }

  /** A signal from the relay, which has already rebuilt it as a `VoiceSignal`. */
  receive(from: number, signal: unknown): void {
    const voiceSignal = signal as VoiceSignal;
    // An offer can arrive before the next tick: judge it against the positions known now.
    if (voiceSignal.type === 'offer') this.tick();
    for (const handler of this.signalHandlers) handler(String(from), voiceSignal);
  }

  /** Sends the current positions: on a timer, and from the game on every frame. */
  tick(): void {
    if (this.room.id === undefined) return;
    const peers = new Map<string, PlayerPose3D>();
    for (const id of this.room.peerIds) {
      const pose = this.locate(id);
      if (pose) peers.set(String(id), pose);
    }
    const update: PeersUpdate = { local: this.listener(), peers };
    for (const handler of this.updateHandlers) handler(update);
  }

  close(): void {
    clearInterval(this.timer);
    this.signalHandlers.clear();
    this.updateHandlers.clear();
  }
}

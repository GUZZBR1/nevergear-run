import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayVoiceBridge, TICK_MS, type VoiceRoom } from '../src/net/voiceBridge.ts';
import type { PeersUpdate, PlayerPose3D, VoiceSignal } from '../src/voice/types.ts';

describe('RelayVoiceBridge', () => {
  afterEach(() => void vi.useRealTimers());

  const offer: VoiceSignal = { connectionId: 'c', type: 'offer', sdp: 's' };
  const listener: PlayerPose3D = { x: 1, y: 2, z: 3, yawRad: 0.5 };

  function setup() {
    const sent: [number, VoiceSignal][] = [];
    const room: { id: number | undefined; peerIds: number[]; sendSignal: VoiceRoom['sendSignal'] } = {
      id: undefined,
      peerIds: [],
      sendSignal: (to, signal) => void sent.push([to, signal]),
    };
    const positions = new Map<number, PlayerPose3D>();
    const bridge = new RelayVoiceBridge(room, (id) => positions.get(id), () => listener);
    const updates: PeersUpdate[] = [];
    bridge.onPeersUpdate((update) => void updates.push(update));
    return { room, sent, positions, bridge, updates };
  }

  it('turns relay numbers into ids and back', () => {
    const { room, sent, bridge } = setup();
    expect(bridge.localPlayerId).toBe('');
    room.id = 12;
    expect(bridge.localPlayerId).toBe('12');
    const seen: [string, VoiceSignal][] = [];
    const stop = bridge.onSignal((from, signal) => void seen.push([from, signal]));
    bridge.receive(3, offer);
    stop();
    bridge.receive(4, offer);
    bridge.sendSignal('3', offer);
    expect([seen, sent]).toEqual([[['3', offer]], [[3, offer]]]);
    bridge.close();
  });

  it('lists only the peers with a position, after the welcome', () => {
    const { room, positions, bridge, updates } = setup();
    room.peerIds = [2, 3];
    positions.set(2, { x: 5, y: 0, z: 0 });
    bridge.tick();
    expect(updates).toEqual([]);
    room.id = 1;
    bridge.tick();
    expect(updates).toEqual([{ local: listener, peers: new Map([['2', { x: 5, y: 0, z: 0 }]]) }]);
    bridge.close();
  });

  it('brings positions up to date before delivering an offer', () => {
    const { room, positions, bridge, updates } = setup();
    room.id = 2;
    room.peerIds = [1];
    positions.set(1, { x: 0, y: 0, z: 0 });
    const known: boolean[] = [];
    bridge.onSignal(() => void known.push(updates.at(-1)?.peers.has('1') ?? false));
    bridge.receive(1, offer);
    expect(known).toEqual([true]);
    bridge.close();
  });

  it('keeps sending positions without animation frames, until closed', () => {
    vi.useFakeTimers();
    const { room, bridge, updates } = setup();
    room.id = 1;
    vi.advanceTimersByTime(1000);
    expect(updates.length).toBeGreaterThanOrEqual(1000 / TICK_MS);
    bridge.close();
    const count = updates.length;
    vi.advanceTimersByTime(5000);
    expect(updates).toHaveLength(count);
  });
});

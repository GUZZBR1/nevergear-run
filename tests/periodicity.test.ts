import { describe, expect, it } from 'vitest';
import { analyzePeriodicity, type TimedValue } from '../src/detector/periodicity.ts';

function collect(gen: (t: number) => number, steps: readonly number[], untilMs = 5000): TimedValue[] {
  const out: TimedValue[] = [];
  let t = 0;
  let i = 0;
  while (t <= untilMs) {
    out.push({ t, value: gen(t) });
    t += steps[i % steps.length]!;
    i += 1;
  }
  return out;
}

describe('unbiased normalized autocorrelation periodicity', () => {
  it.each([
    ['480 ms jog at 20 fps', 480, [50]],
    ['470 ms jog at 30 fps', 470, [33]],
    ['350 ms run at 10 fps CPU rate', 350, [100]],
    ['240 ms fast jog on uneven ~18 fps frames', 240, [36, 54, 48, 74, 62]],
    ['200 ms fast-feet sprint (300 spm)', 200, [33]],
  ] as const)('accurately detects %s', (_label, periodMs, steps) => {
    const samples = collect((t) => Math.sin((2 * Math.PI * t) / periodMs), steps, 3000);
    const result = analyzePeriodicity(samples, 185, 495);
    expect(result.periodic).toBe(true);
    expect(Math.abs(result.periodMs - periodMs)).toBeLessThan(8);
    expect(result.regularity).toBeGreaterThan(0.8);
  });

  it('survives a shallow/missed peak every third stride', () => {
    const periodMs = 350;
    const samples = collect(
      (t) => (Math.floor(t / periodMs) % 3 === 2 ? 0.35 : 1) * Math.sin((2 * Math.PI * t) / periodMs),
      [33],
      3500,
    );
    const result = analyzePeriodicity(samples, 185, 495);
    expect(result.periodic).toBe(true);
    expect(Math.abs(result.periodMs - periodMs)).toBeLessThan(10);
  });

  it.each([
    ['511 ms slow bob on uneven frames', 511, [36, 54, 48, 74, 62]],
    ['524 ms slow bob at 20 fps', 524, [50]],
    ['800 ms slow bob at 30 fps', 800, [33]],
  ] as const)('rejects %s without flank leakage into the running band', (_label, periodMs, steps) => {
    const samples = collect((t) => Math.sin((2 * Math.PI * t) / periodMs), steps, 5000);
    for (let end = 16; end <= samples.length; end += 1) {
      expect(analyzePeriodicity(samples.slice(0, end), 185, 495).periodic).toBe(false);
    }
  });

  it('rejects arrhythmic flickers, single pulses, and flat signals', () => {
    const flicker = collect((t) => (t % 1900 < 500 ? Math.sin((2 * Math.PI * 2.5 * t) / 1000) : 0), [33], 6000);
    for (let end = 16; end <= flicker.length; end += 1) {
      expect(analyzePeriodicity(flicker.slice(0, end), 185, 495).periodic).toBe(false);
    }
    const pulse = collect((t) => (t > 1200 && t < 1600 ? Math.sin((Math.PI * (t - 1200)) / 400) : 0), [33], 3000);
    expect(analyzePeriodicity(pulse, 185, 495).periodic).toBe(false);
    const flat = collect(() => 0.42, [33], 3000);
    expect(analyzePeriodicity(flat, 185, 495).periodic).toBe(false);
  });

  it('tracks running periodicity across irregular ~10 fps frames with recurring 300 ms dropped-frame gaps', () => {
    const periodMs = 380;
    const steps = [85, 115, 95, 110, 95];
    const samples: TimedValue[] = [];
    let t = 0;
    let i = 0;
    while (t <= 6000) {
      samples.push({ t, value: Math.sin((2 * Math.PI * t) / periodMs) });
      i += 1;
      t += i % 10 === 0 ? 300 : steps[i % steps.length]!;
    }
    const postWarmup = [];
    for (let end = 12; end <= samples.length; end += 1) {
      if (samples[end - 1]!.t < 2000) continue;
      postWarmup.push(analyzePeriodicity(samples.slice(0, end), 185, 495));
    }
    const periodicResults = postWarmup.filter((r) => r.periodic);
    expect(periodicResults.length).toBeGreaterThan(postWarmup.length * 0.75);
    for (const r of periodicResults) {
      expect(Math.abs(r.periodMs - periodMs)).toBeLessThan(15);
    }

    // Slow bobs on the exact same irregular 10 fps + 300 ms gap stream must still be rejected.
    const slow: TimedValue[] = [];
    t = 0;
    i = 0;
    while (t <= 6000) {
      slow.push({ t, value: Math.sin((2 * Math.PI * t) / 520) });
      i += 1;
      t += i % 10 === 0 ? 300 : steps[i % steps.length]!;
    }
    for (let end = 12; end <= slow.length; end += 1) {
      expect(analyzePeriodicity(slow.slice(0, end), 185, 495).periodic).toBe(false);
    }
  });

  it('breaks across tracking gaps larger than maxGapMs instead of interpolating across dead air', () => {
    const before = collect((t) => Math.sin((2 * Math.PI * t) / 350), [33], 2000);
    const after = collect((t) => Math.sin((2 * Math.PI * t) / 350), [33], 800).map((s) => ({
      t: s.t + 2600,
      value: s.value,
    }));
    // After the 600 ms gap only 800 ms of contiguous signal remains (< 1400 ms minSpanMs).
    expect(analyzePeriodicity([...before, ...after], 185, 495).periodic).toBe(false);
  });
});

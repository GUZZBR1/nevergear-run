import { analyzePeriodicity, type TimedValue } from './periodicity.ts';
import type { TorsoVerticalSample } from './torsoVertical.ts';

export interface ContinuousSpeedReading {
  measuredAtMs: number;
  cadenceSpm: number;
  periodicity01: number;
  verticalVelocityRms: number;
  coherentVerticalVelocityRms: number;
  accelerationRms: number;
  intensity01: number;
  speedMps: number;
  smoothedSpeedMps: number;
  confidence01: number;
}

interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const LOW_CUT_HZ = 0.7;
const HIGH_CUT_HZ = 7;
const BUTTERWORTH_Q = Math.SQRT1_2;
const HISTORY_MS = 1500;
const AMPLITUDE_WINDOW_MS = 1200;
const VELOCITY_WINDOW_MS = 300;
const MIN_PERIOD_MS = 175;
const MAX_PERIOD_MS = 1200;
const PERIODICITY_GATE_START = 0.3;
const PERIODICITY_GATE_FULL = 0.55;
const DISPLACEMENT_GATE_START = 0.0025;
const DISPLACEMENT_GATE_FULL = 0.006;
const MIN_EFFECTIVE_STEP_M = 0.45;
const VERTICAL_STEP_GAIN_M = 35;
const ARM_STEP_GAIN_M = 8;
const MAX_EFFECTIVE_STEP_M = 1.7;
const TAU_UP_S = 0.25;
const TAU_DOWN_S = 0.5;
const TAU_STOP_S = 0.15;
const INTENSITY_FULL_ACCELERATION = 5;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const x = clamp01((value - edge0) / (edge1 - edge0));
  return x * x * (3 - 2 * x);
}

function biquadCoefficients(kind: 'lowpass' | 'highpass', sampleHz: number, cutoffHz: number): BiquadCoefficients {
  const w0 = (2 * Math.PI * cutoffHz) / sampleHz;
  const sine = Math.sin(w0);
  const cosine = Math.cos(w0);
  const alpha = sine / (2 * BUTTERWORTH_Q);
  const a0 = 1 + alpha;
  if (kind === 'lowpass') {
    return {
      b0: ((1 - cosine) / 2) / a0,
      b1: (1 - cosine) / a0,
      b2: ((1 - cosine) / 2) / a0,
      a1: (-2 * cosine) / a0,
      a2: (1 - alpha) / a0,
    };
  }
  return {
    b0: ((1 + cosine) / 2) / a0,
    b1: -(1 + cosine) / a0,
    b2: ((1 + cosine) / 2) / a0,
    a1: (-2 * cosine) / a0,
    a2: (1 - alpha) / a0,
  };
}

class Biquad {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  update(input: number, c: BiquadCoefficients): number {
    const output = c.b0 * input + c.b1 * this.x1 + c.b2 * this.x2 - c.a1 * this.y1 - c.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = input;
    this.y2 = this.y1;
    this.y1 = output;
    return output;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
}

class CausalBandpass {
  private readonly highpass = new Biquad();
  private readonly lowpass = new Biquad();

  update(input: number, dtMs: number): number {
    const sampleHz = 1000 / Math.max(8, Math.min(120, dtMs));
    const high = biquadCoefficients('highpass', sampleHz, LOW_CUT_HZ);
    const low = biquadCoefficients('lowpass', sampleHz, HIGH_CUT_HZ);
    return this.lowpass.update(this.highpass.update(input, high), low);
  }

  reset(): void {
    this.highpass.reset();
    this.lowpass.reset();
  }
}

function trim(entries: TimedValue[], nowMs: number, maxAgeMs: number): void {
  let retained = 0;
  for (const entry of entries) {
    if (nowMs - entry.t <= maxAgeMs) {
      entries[retained] = entry;
      retained += 1;
    }
  }
  entries.length = retained;
}

function rms(entries: readonly TimedValue[], nowMs: number, maxAgeMs: number, centered: boolean): number {
  const values = entries.filter((entry) => nowMs - entry.t <= maxAgeMs).map((entry) => entry.value);
  if (values.length < 2) return 0;
  const mean = centered ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

function coherentRms(entries: readonly TimedValue[], nowMs: number, maxAgeMs: number, frequencyHz: number): number {
  const window = entries.filter((entry) => nowMs - entry.t <= maxAgeMs);
  if (window.length < 3 || frequencyHz <= 0) return 0;
  const mean = window.reduce((sum, entry) => sum + entry.value, 0) / window.length;
  let cosine = 0;
  let sine = 0;
  for (const entry of window) {
    const phase = 2 * Math.PI * frequencyHz * (entry.t / 1000);
    const value = entry.value - mean;
    cosine += value * Math.cos(phase);
    sine += value * Math.sin(phase);
  }
  cosine /= window.length;
  sine /= window.length;
  return Math.SQRT2 * Math.hypot(cosine, sine);
}

/**
 * Continuous virtual-speed estimate for running in place. The output is a calibrated game signal,
 * not physical overground speed: horizontal displacement in the room is zero by definition.
 */
export class ContinuousSpeedEstimator {
  private readonly verticalFilter = new CausalBandpass();
  private readonly armFilter = new CausalBandpass();
  private verticalHistory: TimedValue[] = [];
  private rawVerticalHistory: TimedValue[] = [];
  private verticalVelocityHistory: TimedValue[] = [];
  private armHistory: TimedValue[] = [];
  private lastSampleAt?: number;
  private lastOutputAt?: number;
  private previousRawVertical?: number;
  private smoothedSpeedMps = 0;

  update(sample: TorsoVerticalSample | undefined, nowMs: number): ContinuousSpeedReading {
    if (sample) {
      const width = Math.max(sample.shoulders.width, 1e-6);
      const vertical = (sample.shoulders.left + sample.shoulders.right) / 2 / width;
      const arm =
        Number.isFinite(sample.shoulders.leftWrist) && Number.isFinite(sample.shoulders.rightWrist)
          ? (sample.shoulders.leftWrist - sample.shoulders.rightWrist) / width
          : Number.NaN;
      const dtMs = this.lastSampleAt === undefined ? 33.3 : nowMs - this.lastSampleAt;
      if (dtMs > 0 && dtMs <= 150) {
        const filteredVertical = this.verticalFilter.update(vertical, dtMs);
        this.verticalHistory.push({ t: nowMs, value: filteredVertical });
        this.rawVerticalHistory.push({ t: nowMs, value: vertical });
        if (this.previousRawVertical !== undefined) {
          this.verticalVelocityHistory.push({
            t: nowMs,
            value: (vertical - this.previousRawVertical) / (dtMs / 1000),
          });
        }
        this.previousRawVertical = vertical;
        if (Number.isFinite(arm)) {
          this.armHistory.push({ t: nowMs, value: this.armFilter.update(arm, dtMs) });
        }
      } else if (dtMs > 150) {
        this.verticalFilter.reset();
        this.armFilter.reset();
        this.previousRawVertical = undefined;
      }
      this.lastSampleAt = nowMs;
    }

    trim(this.verticalHistory, nowMs, HISTORY_MS);
    trim(this.rawVerticalHistory, nowMs, VELOCITY_WINDOW_MS);
    trim(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS);
    trim(this.armHistory, nowMs, HISTORY_MS);

    const periodicity = analyzePeriodicity(this.verticalHistory, MIN_PERIOD_MS, MAX_PERIOD_MS, {
      windowMs: HISTORY_MS,
      minSpanMs: 1200,
      maxGapMs: 250,
      interpGapMs: 150,
      stepMs: 25,
      maxLagMs: MAX_PERIOD_MS,
      minTrough: -0.2,
      minR1: 0,
      checkStationarity: false,
    });
    const frequencyHz = periodicity.periodMs > 0 ? 1000 / periodicity.periodMs : 0;
    const periodicity01 = clamp01(periodicity.regularity);
    const rawVerticalVelocityRms = rms(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS, false);
    const verticalAmplitudeRms = rms(this.verticalHistory, nowMs, AMPLITUDE_WINDOW_MS, true);
    const armAmplitudeRms = rms(this.armHistory, nowMs, AMPLITUDE_WINDOW_MS, true);
    const shortVerticalAmplitudeRms = Math.min(
      rms(this.verticalHistory, nowMs, VELOCITY_WINDOW_MS, true),
      coherentRms(this.verticalHistory, nowMs, VELOCITY_WINDOW_MS, frequencyHz),
    );
    const frequencyCoherentVelocityRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * shortVerticalAmplitudeRms : 0;
    const coherentVerticalVelocityRms = Math.min(rawVerticalVelocityRms, frequencyCoherentVelocityRms);
    const verticalVelocityRms = rawVerticalVelocityRms;
    const shortRawVerticalRms = rms(this.rawVerticalHistory, nowMs, VELOCITY_WINDOW_MS, true);
    const gate =
      smoothstep(PERIODICITY_GATE_START, PERIODICITY_GATE_FULL, periodicity01) *
      smoothstep(DISPLACEMENT_GATE_START, DISPLACEMENT_GATE_FULL, shortRawVerticalRms);
    const effectiveStepM = Math.min(
      MAX_EFFECTIVE_STEP_M,
      MIN_EFFECTIVE_STEP_M + VERTICAL_STEP_GAIN_M * verticalAmplitudeRms + ARM_STEP_GAIN_M * armAmplitudeRms,
    );
    const speedMps = gate * frequencyHz * effectiveStepM;
    const accelerationRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * coherentVerticalVelocityRms : 0;

    const previousOutputAt = this.lastOutputAt;
    const dtS = previousOutputAt === undefined ? 0 : Math.min(0.5, Math.max(0, (nowMs - previousOutputAt) / 1000));
    const tau = speedMps > this.smoothedSpeedMps ? TAU_UP_S : shortRawVerticalRms < DISPLACEMENT_GATE_START ? TAU_STOP_S : TAU_DOWN_S;
    const alpha = dtS > 0 ? 1 - Math.exp(-dtS / tau) : 0;
    this.smoothedSpeedMps += (speedMps - this.smoothedSpeedMps) * alpha;
    if (speedMps === 0 && shortRawVerticalRms < DISPLACEMENT_GATE_START * 0.5 && this.smoothedSpeedMps < 0.01)
      this.smoothedSpeedMps = 0;
    this.lastOutputAt = nowMs;

    return {
      measuredAtMs: nowMs,
      cadenceSpm: frequencyHz * 60,
      periodicity01,
      verticalVelocityRms,
      coherentVerticalVelocityRms,
      accelerationRms,
      intensity01: clamp01(accelerationRms / INTENSITY_FULL_ACCELERATION),
      speedMps,
      smoothedSpeedMps: this.smoothedSpeedMps,
      confidence01: gate,
    };
  }

  reset(): void {
    this.verticalFilter.reset();
    this.armFilter.reset();
    this.verticalHistory = [];
    this.rawVerticalHistory = [];
    this.verticalVelocityHistory = [];
    this.armHistory = [];
    this.lastSampleAt = undefined;
    this.lastOutputAt = undefined;
    this.previousRawVertical = undefined;
    this.smoothedSpeedMps = 0;
  }
}

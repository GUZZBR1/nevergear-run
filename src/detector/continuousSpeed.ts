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

const HISTORY_MS = 1500;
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
const BASELINE_TAU_S = 2.5;
const MAX_BASELINE_STEP_MS = 250;
const MAX_DERIVATIVE_GAP_MS = 150;
/** Longest camera hitch masked out of the history; a longer one starts the measurement over. */
const MAX_CAMERA_HITCH_MS = 280;
/** Longest frame interval still bridged by a straight line, enough for a camera at 6 fps. */
const MAX_INTERP_GAP_MS = 180;
const MIN_HARMONIC_WINDOW_MS = 350;
const MAX_HARMONIC_WINDOW_MS = 1200;
const MIN_HARMONIC_SAMPLES = 4;
const MAX_HARMONIC_CONDITION = 50;
const PERIODICITY_MIN_OBSERVED_COVERAGE = 0.5;
const PERIODICITY_MIN_PAIR_COVERAGE = 0.25;
const FREQUENCY_MEMORY_MS = 1500;
const MAX_JUMP_BRIDGE_MS = 700;

interface Evidence {
  frequencyHz: number;
  frequencyMeasured: boolean;
  periodicity01: number;
  verticalVelocityRms: number;
  coherentVerticalVelocityRms: number;
  accelerationRms: number;
  intensity01: number;
  movementAmplitudeRms: number;
  speedMps: number;
  confidence01: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const x = clamp01((value - edge0) / (edge1 - edge0));
  return x * x * (3 - 2 * x);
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

function solve3(matrix: readonly (readonly number[])[], rhs: readonly number[]): number[] | undefined {
  const rows = matrix.map((row, index) => [row[0]!, row[1]!, row[2]!, rhs[index]!]);
  for (let column = 0; column < 3; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < 3; row += 1) {
      if (Math.abs(rows[row]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = row;
    }
    if (Math.abs(rows[pivot]![column]!) < 1e-10) return undefined;
    if (pivot !== column) {
      const temporary = rows[column]!;
      rows[column] = rows[pivot]!;
      rows[pivot] = temporary;
    }
    for (let row = 0; row < 3; row += 1) {
      if (row === column) continue;
      const factor = rows[row]![column]! / rows[column]![column]!;
      for (let index = column; index < 4; index += 1) rows[row]![index]! -= factor * rows[column]![index]!;
    }
  }
  return rows.map((row, index) => row[3]! / row[index]!);
}

function frobeniusCondition3(matrix: readonly (readonly number[])[]): number | undefined {
  const columns = [
    solve3(matrix, [1, 0, 0]),
    solve3(matrix, [0, 1, 0]),
    solve3(matrix, [0, 0, 1]),
  ];
  if (columns.some((column) => column === undefined)) return undefined;
  const norm = (values: readonly number[]) => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  const matrixNorm = norm(matrix.flat());
  const inverseNorm = norm(columns.flatMap((column) => column!));
  return matrixNorm * inverseNorm;
}

/** Least-squares displacement RMS at one frequency; the intercept keeps posture out of the fit. */
function harmonicRms(
  entries: readonly TimedValue[],
  nowMs: number,
  windowMs: number,
  frequencyHz: number,
): number {
  // A camera hitch holds no evidence, so the window reaches back past the longest one inside it.
  let hitchMs = 0;
  for (let i = entries.length - 1; i > 0 && nowMs - entries[i]!.t <= windowMs; i -= 1) {
    const gapMs = entries[i]!.t - entries[i - 1]!.t;
    if (gapMs > MAX_DERIVATIVE_GAP_MS && gapMs <= MAX_CAMERA_HITCH_MS) hitchMs = Math.max(hitchMs, gapMs);
  }
  const reachMs = windowMs + hitchMs;
  const window = entries.filter((entry) => nowMs - entry.t <= reachMs);
  if (window.length < MIN_HARMONIC_SAMPLES || frequencyHz <= 0) return 0;
  const first = window[0]!;
  const last = window[window.length - 1]!;
  const periodMs = 1000 / frequencyHz;
  const spanMs = last.t - first.t;
  if (spanMs < Math.min(windowMs * 0.65, periodMs * 0.7)) return 0;

  const originMs = (first.t + last.t) / 2;
  let n = 0;
  let sumC = 0;
  let sumS = 0;
  let sumCC = 0;
  let sumCS = 0;
  let sumSS = 0;
  let sumY = 0;
  let sumCY = 0;
  let sumSY = 0;
  for (const entry of window) {
    const phase = (2 * Math.PI * frequencyHz * (entry.t - originMs)) / 1000;
    const cosine = Math.cos(phase);
    const sine = Math.sin(phase);
    const value = entry.value;
    n += 1;
    sumC += cosine;
    sumS += sine;
    sumCC += cosine * cosine;
    sumCS += cosine * sine;
    sumSS += sine * sine;
    sumY += value;
    sumCY += cosine * value;
    sumSY += sine * value;
  }
  const normal = [
    [n, sumC, sumS],
    [sumC, sumCC, sumCS],
    [sumS, sumCS, sumSS],
  ];
  const condition = frobeniusCondition3(normal);
  if (condition === undefined || condition > MAX_HARMONIC_CONDITION) return 0;
  const fit = solve3(normal, [sumY, sumCY, sumSY]);
  if (!fit) return 0;
  return Math.hypot(fit[1]!, fit[2]!) / Math.SQRT2;
}

const ZERO_EVIDENCE: Evidence = {
  frequencyHz: 0,
  frequencyMeasured: false,
  periodicity01: 0,
  verticalVelocityRms: 0,
  coherentVerticalVelocityRms: 0,
  accelerationRms: 0,
  intensity01: 0,
  movementAmplitudeRms: 0,
  speedMps: 0,
  confidence01: 0,
};

/**
 * Continuous virtual-speed estimate for running in place. The output is a calibrated game signal,
 * not physical overground speed: horizontal displacement in the room is zero by definition.
 */
export class ContinuousSpeedEstimator {
  private verticalHistory: TimedValue[] = [];
  private verticalVelocityHistory: TimedValue[] = [];
  private armHistory: TimedValue[] = [];
  private verticalBaseline?: number;
  private previousVertical?: number;
  private lastSampleAt?: number;
  private lastOutputAt?: number;
  private previousEvidence?: Evidence;
  private suspendedEvidence?: Evidence;
  private suspensionStartedAtMs?: number;
  private frequencyMemory?: { frequencyHz: number; periodicity01: number; notAfterMs: number };
  private smoothedSpeedMps = 0;

  update(
    sample: TorsoVerticalSample | undefined,
    nowMs: number,
    options: { suspend?: boolean } = {},
  ): ContinuousSpeedReading {
    if (sample && !options.suspend) this.ingest(sample, nowMs);

    let evidence: Evidence;
    if (options.suspend) {
      this.suspensionStartedAtMs ??= nowMs;
      if (!this.suspendedEvidence) {
        this.suspendedEvidence = this.previousEvidence?.frequencyMeasured ? this.previousEvidence : ZERO_EVIDENCE;
        if (this.suspendedEvidence.frequencyHz > 0) {
          this.frequencyMemory = {
            frequencyHz: this.suspendedEvidence.frequencyHz,
            periodicity01: this.suspendedEvidence.periodicity01,
            notAfterMs: nowMs + FREQUENCY_MEMORY_MS,
          };
        } else {
          this.frequencyMemory = undefined;
        }
      } else if (this.frequencyMemory && this.suspendedEvidence.frequencyHz > 0) {
        this.frequencyMemory.notAfterMs = nowMs + FREQUENCY_MEMORY_MS;
      }
      const bridging = nowMs - this.suspensionStartedAtMs <= MAX_JUMP_BRIDGE_MS;
      if (!bridging) this.frequencyMemory = undefined;
      evidence = bridging ? this.suspendedEvidence : ZERO_EVIDENCE;
    } else {
      this.suspendedEvidence = undefined;
      this.suspensionStartedAtMs = undefined;
      evidence = this.measure(nowMs);
      this.previousEvidence = evidence;
    }

    const previousOutputAt = this.lastOutputAt;
    const dtS = previousOutputAt === undefined ? 0 : Math.min(0.5, Math.max(0, (nowMs - previousOutputAt) / 1000));
    const tau =
      evidence.speedMps > this.smoothedSpeedMps
        ? TAU_UP_S
        : evidence.movementAmplitudeRms < DISPLACEMENT_GATE_START
          ? TAU_STOP_S
          : TAU_DOWN_S;
    const alpha = dtS > 0 ? 1 - Math.exp(-dtS / tau) : 0;
    this.smoothedSpeedMps += (evidence.speedMps - this.smoothedSpeedMps) * alpha;
    if (evidence.speedMps === 0 && evidence.movementAmplitudeRms < DISPLACEMENT_GATE_START * 0.5 && this.smoothedSpeedMps < 0.01)
      this.smoothedSpeedMps = 0;
    this.lastOutputAt = nowMs;

    return {
      measuredAtMs: nowMs,
      cadenceSpm: evidence.frequencyHz * 60,
      periodicity01: evidence.periodicity01,
      verticalVelocityRms: evidence.verticalVelocityRms,
      coherentVerticalVelocityRms: evidence.coherentVerticalVelocityRms,
      accelerationRms: evidence.accelerationRms,
      intensity01: evidence.intensity01,
      speedMps: evidence.speedMps,
      smoothedSpeedMps: this.smoothedSpeedMps,
      confidence01: evidence.confidence01,
    };
  }

  /** Drops already-ingested ascent frames when a jump is recognized slightly after takeoff. */
  discardSince(startMs: number): void {
    this.verticalHistory = this.verticalHistory.filter((entry) => entry.t < startMs);
    this.verticalVelocityHistory = this.verticalVelocityHistory.filter((entry) => entry.t < startMs);
    this.armHistory = this.armHistory.filter((entry) => entry.t < startMs);
  }

  private ingest(sample: TorsoVerticalSample, nowMs: number): void {
    const width = Math.max(sample.shoulders.width, 1e-6);
    const midpoint = (sample.shoulders.left + sample.shoulders.right) / 2;
    const baseline = this.verticalBaseline ?? midpoint;
    const vertical = (midpoint - baseline) / width;
    const dtMs = this.lastSampleAt === undefined ? 0 : nowMs - this.lastSampleAt;

    if (this.verticalBaseline === undefined) this.verticalBaseline = midpoint;
    else if (dtMs > 0) {
      const baselineDtS = Math.min(dtMs, MAX_BASELINE_STEP_MS) / 1000;
      const follow = 1 - Math.exp(-baselineDtS / BASELINE_TAU_S);
      this.verticalBaseline += (midpoint - this.verticalBaseline) * follow;
    }

    this.verticalHistory.push({ t: nowMs, value: vertical });
    if (this.previousVertical !== undefined && dtMs > 0 && dtMs <= MAX_DERIVATIVE_GAP_MS) {
      this.verticalVelocityHistory.push({ t: nowMs, value: (vertical - this.previousVertical) / (dtMs / 1000) });
    }
    this.previousVertical = vertical;

    const arm =
      Number.isFinite(sample.shoulders.leftWrist) && Number.isFinite(sample.shoulders.rightWrist)
        ? (sample.shoulders.leftWrist - sample.shoulders.rightWrist) / width
        : Number.NaN;
    if (Number.isFinite(arm)) this.armHistory.push({ t: nowMs, value: arm });
    this.lastSampleAt = nowMs;
  }

  private measure(nowMs: number): Evidence {
    trim(this.verticalHistory, nowMs, HISTORY_MS);
    trim(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS);
    trim(this.armHistory, nowMs, HISTORY_MS);

    const memoryForGap = this.frequencyMemory && nowMs <= this.frequencyMemory.notAfterMs ? this.frequencyMemory : undefined;
    const periodicity = analyzePeriodicity(this.verticalHistory, MIN_PERIOD_MS, MAX_PERIOD_MS, {
      windowMs: HISTORY_MS,
      minSpanMs: 1200,
      maxGapMs: memoryForGap ? 700 : MAX_CAMERA_HITCH_MS,
      minObservedCoverage: PERIODICITY_MIN_OBSERVED_COVERAGE,
      minPairCoverage: PERIODICITY_MIN_PAIR_COVERAGE,
      interpGapMs: MAX_INTERP_GAP_MS,
      stepMs: 25,
      maxLagMs: MAX_PERIOD_MS,
      minTrough: -0.2,
      minR1: 0.2,
      checkStationarity: true,
    });
    const measuredFrequencyHz = periodicity.periodic && periodicity.periodMs > 0 ? 1000 / periodicity.periodMs : 0;
    const memory = memoryForGap;
    const frequencyHz = measuredFrequencyHz || memory?.frequencyHz || 0;
    const periodicity01 = measuredFrequencyHz
      ? clamp01(periodicity.regularity)
      : memory
        ? clamp01(memory.periodicity01)
        : 0;

    const verticalVelocityRms = rms(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS, false);
    const harmonicWindowMs =
      frequencyHz > 0
        ? Math.max(MIN_HARMONIC_WINDOW_MS, Math.min(MAX_HARMONIC_WINDOW_MS, 1000 / frequencyHz))
        : MIN_HARMONIC_WINDOW_MS;
    const verticalAmplitudeRms = harmonicRms(this.verticalHistory, nowMs, harmonicWindowMs, frequencyHz);
    const armAmplitudeRms = rms(this.armHistory, nowMs, Math.max(harmonicWindowMs, 600), true);
    const gate =
      smoothstep(PERIODICITY_GATE_START, PERIODICITY_GATE_FULL, periodicity01) *
      smoothstep(DISPLACEMENT_GATE_START, DISPLACEMENT_GATE_FULL, verticalAmplitudeRms);
    const effectiveStepM = Math.min(
      MAX_EFFECTIVE_STEP_M,
      MIN_EFFECTIVE_STEP_M + VERTICAL_STEP_GAIN_M * verticalAmplitudeRms + ARM_STEP_GAIN_M * armAmplitudeRms,
    );
    const speedMps = gate * frequencyHz * effectiveStepM;
    const coherentVerticalVelocityRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * verticalAmplitudeRms : 0;
    const accelerationRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * coherentVerticalVelocityRms : 0;

    return {
      frequencyHz,
      frequencyMeasured: measuredFrequencyHz > 0,
      periodicity01,
      verticalVelocityRms,
      coherentVerticalVelocityRms,
      accelerationRms,
      intensity01: clamp01(accelerationRms / INTENSITY_FULL_ACCELERATION),
      movementAmplitudeRms: verticalAmplitudeRms,
      speedMps,
      confidence01: gate,
    };
  }

  reset(): void {
    this.verticalHistory = [];
    this.verticalVelocityHistory = [];
    this.armHistory = [];
    this.verticalBaseline = undefined;
    this.previousVertical = undefined;
    this.lastSampleAt = undefined;
    this.lastOutputAt = undefined;
    this.previousEvidence = undefined;
    this.suspendedEvidence = undefined;
    this.suspensionStartedAtMs = undefined;
    this.frequencyMemory = undefined;
    this.smoothedSpeedMps = 0;
  }
}

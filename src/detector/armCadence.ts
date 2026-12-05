import type { PoseSnapshot } from './types.ts';
import { clamp, isFinitePoint, landmarkConfidence, median, visibleImagePoint } from './math.ts';
import { analyzePeriodicity } from './periodicity.ts';

/**
 * A cadence measurement from the sagittal anti-phase arm swing. This is deliberately only a
 * measurement: it carries no locomotion/admission verdict. MediaPipe's world z is not metric
 * depth, but after confidence, frontality and anti-correlation gates its oscillation is a stable
 * relative timing signal. The period is a full left-right arm cycle, so cadence is 120000/period.
 */
export interface ArmCadenceMeasurement {
  cadenceSpm: number;
  periodMs: number;
  /** Quality of the cadence measurement itself, independent of any whole-body locomotion trust. */
  confidence01: number;
  measuredAtMs: number;
  /** False while a just-measured oscillator is being carried across a short evidence hole. */
  fresh: boolean;
}

type ArmSample = {
  t: number;
  difference: number;
  leftRelative: number;
  rightRelative: number;
  wristDifference: number;
  elbowConfidence: number;
  wristConfidence: number;
  frontal: number;
};

type ExtremaRhythm = {
  periodMs: number;
  ratio: number;
  lastExtremumAtMs: number;
};

const WINDOW_MS = 1900;
const ANALYSIS_WINDOW_MS = 1800;
const QUALITY_WINDOW_MS = 1400;
const MIN_ANALYSIS_SPAN_MS = 1000;
const MIN_SAMPLES = 10;
const MAX_EVIDENCE_GAP_MS = 280;
const MEASUREMENT_HOLD_MS = 400;
const WIDTH_FOLLOW = 0.05;
const MIN_SHOULDER_WIDTH = 0.15;
const MAX_SHOULDER_WIDTH = 0.7;
const MIN_SHOULDER_CONFIDENCE = 0.5;
const MIN_ELBOW_CONFIDENCE = 0.3;
const MIN_WINDOW_ELBOW_CONFIDENCE = 0.6;
const MAX_SAMPLE_FRONTAL_Z = 0.45;
const MAX_WINDOW_FRONTAL_Z = 0.35;
const MIN_OSCILLATION_RMS = 0.12;
const MIN_ANTI_CORRELATION = -0.2;
const MIN_WRIST_CORRELATION = 0.35;
const MIN_WRIST_COVERAGE = 0.45;
const MIN_WRIST_CONFIDENCE = 0.3;
/** Sprint arm cycles in the positive floor reach ~350 ms; 700 ms still excludes slow whole-body drift. */
const MIN_PERIOD_MS = 320;
const MAX_PERIOD_MS = 700;
const EXTREMA_SMOOTHING_MS = 70;
const MIN_EXTREMUM_SW = 0.1;
const EMPTY: ArmCadenceMeasurement = {
  cadenceSpm: 0,
  periodMs: 0,
  confidence01: 0,
  measuredAtMs: Number.NEGATIVE_INFINITY,
  fresh: false,
};

function mean(values: readonly number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function rmsCentered(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const center = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - center) ** 2)));
}

function correlation(left: readonly number[], right: readonly number[]): number {
  if (left.length < 4 || left.length !== right.length) return 0;
  const leftCenter = mean(left);
  const rightCenter = mean(right);
  let dot = 0;
  let leftEnergy = 0;
  let rightEnergy = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]! - leftCenter;
    const b = right[index]! - rightCenter;
    dot += a * b;
    leftEnergy += a * a;
    rightEnergy += b * b;
  }
  return leftEnergy > 1e-12 && rightEnergy > 1e-12 ? dot / Math.sqrt(leftEnergy * rightEnergy) : 0;
}

function longestGapMs(samples: readonly ArmSample[]): number {
  let longest = 0;
  for (let index = 1; index < samples.length; index += 1) {
    longest = Math.max(longest, samples[index]!.t - samples[index - 1]!.t);
  }
  return longest;
}

function intervals(entries: readonly { t: number }[]): number[] {
  const result: number[] = [];
  for (let index = 1; index < entries.length; index += 1) result.push(entries[index]!.t - entries[index - 1]!.t);
  return result;
}

/** Largest mutually consistent interval cluster: one missed or spurious extremum cannot poison the median. */
function consistentIntervals(values: readonly number[]): number[] {
  let best: number[] = [];
  let bestRatio = Number.POSITIVE_INFINITY;
  for (const anchor of values) {
    const group = values.filter((value) => value / anchor >= 0.75 && value / anchor <= 1.33);
    const ratio = group.length ? Math.max(...group) / Math.min(...group) : Number.POSITIVE_INFINITY;
    if (group.length > best.length || (group.length === best.length && ratio < bestRatio)) {
      best = group;
      bestRatio = ratio;
    }
  }
  return best;
}

/**
 * Times same-sign extrema in the current causal window. The alternating half-cycle spacing is
 * part of the evidence: a single repeated bump or a slow drift does not become a cadence merely
 * because it has two distant turning points.
 */
function analyzeExtremaRhythm(samples: readonly ArmSample[], nowMs: number): ExtremaRhythm | undefined {
  const window = samples.filter((sample) => nowMs - sample.t <= ANALYSIS_WINDOW_MS);
  if (window.length < 8 || nowMs - window[0]!.t < 900) return undefined;
  const center = mean(window.map((sample) => sample.difference));
  const smoothed: { t: number; value: number }[] = [];
  let value: number | undefined;
  let previousAt: number | undefined;
  for (const sample of window) {
    const centered = sample.difference - center;
    const dt = previousAt === undefined ? 0 : sample.t - previousAt;
    const alpha = previousAt === undefined || dt > MAX_EVIDENCE_GAP_MS ? 1 : 1 - Math.exp(-dt / EXTREMA_SMOOTHING_MS);
    value = value === undefined || dt > MAX_EVIDENCE_GAP_MS ? centered : value + (centered - value) * alpha;
    previousAt = sample.t;
    smoothed.push({ t: sample.t, value });
  }

  const rawExtrema: { t: number; type: 1 | -1; value: number }[] = [];
  for (let index = 1; index < smoothed.length - 1; index += 1) {
    const before = smoothed[index - 1]!.value;
    const current = smoothed[index]!.value;
    const after = smoothed[index + 1]!.value;
    if (current >= before && current >= after && current > MIN_EXTREMUM_SW) {
      rawExtrema.push({ t: smoothed[index]!.t, type: 1, value: current });
    } else if (current <= before && current <= after && current < -MIN_EXTREMUM_SW) {
      rawExtrema.push({ t: smoothed[index]!.t, type: -1, value: current });
    }
  }

  // If noise creates two same-sign turning points without an intervening opposite one, keep the stronger.
  const sequence: typeof rawExtrema = [];
  for (const extremum of rawExtrema) {
    const last = sequence.at(-1);
    if (last?.type === extremum.type) {
      if (Math.abs(extremum.value) > Math.abs(last.value)) sequence[sequence.length - 1] = extremum;
    } else {
      sequence.push(extremum);
    }
  }

  const peaks = sequence.filter((extremum) => extremum.type === 1);
  const troughs = sequence.filter((extremum) => extremum.type === -1);
  const inBand = (valueMs: number) => valueMs >= MIN_PERIOD_MS && valueMs <= MAX_PERIOD_MS;
  const peakIntervals = intervals(peaks)
    .filter((valueMs) => valueMs >= MIN_PERIOD_MS * 0.9 && valueMs <= MAX_PERIOD_MS * 1.1)
    .slice(-4);
  const troughIntervals = intervals(troughs)
    .filter((valueMs) => valueMs >= MIN_PERIOD_MS * 0.9 && valueMs <= MAX_PERIOD_MS * 1.1)
    .slice(-4);
  const fullCycles = consistentIntervals([...peakIntervals, ...troughIntervals].filter(inBand));
  if (!peakIntervals.length || !troughIntervals.length || fullCycles.length < 3 || sequence.length < 4)
    return undefined;

  const periodMs = median(fullCycles);
  const ratio = Math.max(...fullCycles) / Math.min(...fullCycles);
  const peakPeriod = median(peakIntervals);
  const troughPeriod = median(troughIntervals);
  const signAgreement = Math.abs(peakPeriod - troughPeriod) / Math.max(peakPeriod, troughPeriod);
  let alternations = 0;
  let badHalfCycles = 0;
  for (let index = 1; index < sequence.length; index += 1) {
    if (sequence[index]!.type === sequence[index - 1]!.type) continue;
    alternations += 1;
    const halfCycle = sequence[index]!.t - sequence[index - 1]!.t;
    if (halfCycle < periodMs * 0.22 || halfCycle > periodMs * 0.78) badHalfCycles += 1;
  }
  const lastExtremumAtMs = Math.max(
    peaks.at(-1)?.t ?? Number.NEGATIVE_INFINITY,
    troughs.at(-1)?.t ?? Number.NEGATIVE_INFINITY,
  );
  const valid =
    ratio <= 1.5 &&
    signAgreement <= 0.22 &&
    alternations >= 3 &&
    badHalfCycles <= Math.max(1, Math.floor(alternations / 3)) &&
    nowMs - lastExtremumAtMs <= 500;
  return valid ? { periodMs, ratio, lastExtremumAtMs } : undefined;
}

/** Measures the arm oscillator. Fusion with whole-body evidence is the caller's responsibility. */
export class ArmCadenceTracker {
  private widthScale?: number;
  private samples: ArmSample[] = [];
  private recentPeriodsMs: number[] = [];
  private lastMeasurement?: ArmCadenceMeasurement;

  update(snapshot: PoseSnapshot, nowMs = snapshot.timestampMs): ArmCadenceMeasurement {
    const sample = this.readSample(snapshot);
    let addedSample = false;
    if (sample) {
      if (this.samples.at(-1)?.t === sample.t) {
        this.samples[this.samples.length - 1] = sample;
        addedSample = true;
      } else if (!this.samples.length || sample.t > this.samples.at(-1)!.t) {
        this.samples.push(sample);
        addedSample = true;
      }
    }
    this.samples = this.samples.filter((entry) => nowMs - entry.t <= WINDOW_MS);

    const measured = addedSample ? this.measure(nowMs) : undefined;
    if (measured) {
      this.recentPeriodsMs.push(measured.periodMs);
      if (this.recentPeriodsMs.length > 5) this.recentPeriodsMs.shift();
      const periodMs = median(this.recentPeriodsMs);
      this.lastMeasurement = {
        cadenceSpm: 120_000 / periodMs,
        periodMs,
        confidence01: measured.confidence01,
        measuredAtMs: measured.measuredAtMs,
        fresh: true,
      };
      return this.lastMeasurement;
    }

    if (!this.lastMeasurement) return EMPTY;
    const ageMs = nowMs - this.lastMeasurement.measuredAtMs;
    if (ageMs > MEASUREMENT_HOLD_MS) {
      this.lastMeasurement = undefined;
      this.recentPeriodsMs = [];
      return EMPTY;
    }
    return {
      ...this.lastMeasurement,
      confidence01: this.lastMeasurement.confidence01 * (1 - 0.4 * (ageMs / MEASUREMENT_HOLD_MS)),
      fresh: false,
    };
  }

  reset(): void {
    this.widthScale = undefined;
    this.samples = [];
    this.recentPeriodsMs = [];
    this.lastMeasurement = undefined;
  }

  private readSample(snapshot: PoseSnapshot): ArmSample | undefined {
    const world = snapshot.worldLandmarks;
    const leftShoulder = world[11];
    const rightShoulder = world[12];
    const leftElbow = world[13];
    const rightElbow = world[14];
    if (
      !isFinitePoint(leftShoulder) ||
      !isFinitePoint(rightShoulder) ||
      !isFinitePoint(leftElbow) ||
      !isFinitePoint(rightElbow)
    )
      return undefined;
    if (landmarkConfidence(leftShoulder, rightShoulder) < MIN_SHOULDER_CONFIDENCE) return undefined;
    // World landmarks can remain confident extrapolations after a joint leaves the image. This channel
    // measures observed arm swing, so both image elbows must be inside the frame before z is evidence.
    if (
      !visibleImagePoint(snapshot.landmarks[13], MIN_ELBOW_CONFIDENCE) ||
      !visibleImagePoint(snapshot.landmarks[14], MIN_ELBOW_CONFIDENCE)
    )
      return undefined;

    const width = Math.hypot(leftShoulder.x - rightShoulder.x, leftShoulder.y - rightShoulder.y);
    if (Number.isFinite(width) && width >= MIN_SHOULDER_WIDTH && width <= MAX_SHOULDER_WIDTH) {
      this.widthScale =
        this.widthScale === undefined ? width : this.widthScale + (width - this.widthScale) * WIDTH_FOLLOW;
    }
    const stableWidth = this.widthScale;
    if (!stableWidth || !Number.isFinite(stableWidth)) return undefined;

    const frontal = Math.abs(leftShoulder.z - rightShoulder.z) / stableWidth;
    const elbowConfidence = landmarkConfidence(leftElbow, rightElbow);
    if (frontal > MAX_SAMPLE_FRONTAL_Z || elbowConfidence < MIN_ELBOW_CONFIDENCE) return undefined;

    const leftWrist = world[15];
    const rightWrist = world[16];
    const wristsFinite =
      isFinitePoint(leftWrist) &&
      isFinitePoint(rightWrist) &&
      visibleImagePoint(snapshot.landmarks[15], MIN_WRIST_CONFIDENCE) &&
      visibleImagePoint(snapshot.landmarks[16], MIN_WRIST_CONFIDENCE);
    const wristConfidence = wristsFinite ? landmarkConfidence(leftWrist, rightWrist) : 0;
    return {
      t: snapshot.timestampMs,
      difference: (leftElbow.z - rightElbow.z) / stableWidth,
      leftRelative: (leftElbow.z - leftShoulder.z) / stableWidth,
      rightRelative: (rightElbow.z - rightShoulder.z) / stableWidth,
      wristDifference: wristsFinite ? (leftWrist.z - rightWrist.z) / stableWidth : Number.NaN,
      elbowConfidence,
      wristConfidence,
      frontal,
    };
  }

  private measure(nowMs: number): { periodMs: number; confidence01: number; measuredAtMs: number } | undefined {
    const window = this.samples.filter((sample) => nowMs - sample.t <= ANALYSIS_WINDOW_MS);
    if (window.length < MIN_SAMPLES || window[window.length - 1]!.t - window[0]!.t < MIN_ANALYSIS_SPAN_MS)
      return undefined;
    const recent = window.filter((sample) => nowMs - sample.t <= QUALITY_WINDOW_MS);
    if (recent.length < MIN_SAMPLES) return undefined;
    const latestAtMs = recent[recent.length - 1]!.t;
    if (nowMs - latestAtMs > MAX_EVIDENCE_GAP_MS || longestGapMs(recent) > MAX_EVIDENCE_GAP_MS) return undefined;

    const elbowQuality = mean(recent.map((sample) => sample.elbowConfidence));
    const frontal = mean(recent.map((sample) => sample.frontal));
    const amplitude = rmsCentered(recent.map((sample) => sample.difference));
    const antiCorrelation = correlation(
      recent.map((sample) => sample.leftRelative),
      recent.map((sample) => sample.rightRelative),
    );
    if (
      elbowQuality < MIN_WINDOW_ELBOW_CONFIDENCE ||
      frontal > MAX_WINDOW_FRONTAL_Z ||
      amplitude < MIN_OSCILLATION_RMS ||
      antiCorrelation > MIN_ANTI_CORRELATION
    )
      return undefined;

    const wristSamples = recent.filter(
      (sample) => Number.isFinite(sample.wristDifference) && sample.wristConfidence >= MIN_WRIST_CONFIDENCE,
    );
    const wristCoverage = wristSamples.length / recent.length;
    let wristCorrelation = 0;
    let wristPeriodMs = 0;
    if (wristCoverage >= MIN_WRIST_COVERAGE) {
      wristCorrelation = correlation(
        wristSamples.map((sample) => sample.difference),
        wristSamples.map((sample) => sample.wristDifference),
      );
      if (wristCorrelation < MIN_WRIST_CORRELATION) return undefined;
      const wristPeriodicity = analyzePeriodicity(
        wristSamples.map((sample) => ({ t: sample.t, value: sample.wristDifference })),
        MIN_PERIOD_MS,
        MAX_PERIOD_MS,
        {
          windowMs: ANALYSIS_WINDOW_MS,
          minSpanMs: MIN_ANALYSIS_SPAN_MS,
          maxGapMs: MAX_EVIDENCE_GAP_MS,
          interpGapMs: 140,
          minTrough: -0.2,
          minR1: 0.5,
          minR2: 0.4,
          minHalf: 0.3,
          maxLagMs: 850,
        },
      );
      if (wristPeriodicity.periodic) wristPeriodMs = wristPeriodicity.periodMs;
    }

    const elbowPeriodicity = analyzePeriodicity(
      window.map((sample) => ({ t: sample.t, value: sample.difference })),
      MIN_PERIOD_MS,
      MAX_PERIOD_MS,
      {
        windowMs: ANALYSIS_WINDOW_MS,
        minSpanMs: MIN_ANALYSIS_SPAN_MS,
        maxGapMs: MAX_EVIDENCE_GAP_MS,
        interpGapMs: 140,
        minTrough: -0.2,
        minR1: 0.5,
        minR2: 0.4,
        minHalf: 0.3,
        maxLagMs: 850,
      },
    );
    const extrema = analyzeExtremaRhythm(window, nowMs);
    const wristDisagrees =
      wristPeriodMs > 0 &&
      elbowPeriodicity.periodic &&
      Math.abs(wristPeriodMs - elbowPeriodicity.periodMs) / Math.max(wristPeriodMs, elbowPeriodicity.periodMs) > 0.2;
    if (wristDisagrees) return undefined;

    let periodMs = 0;
    let regularity = 0;
    let methodAgreement = false;
    if (elbowPeriodicity.periodic && extrema) {
      const disagreement =
        Math.abs(elbowPeriodicity.periodMs - extrema.periodMs) / Math.max(elbowPeriodicity.periodMs, extrema.periodMs);
      if (disagreement <= 0.18) {
        periodMs = (elbowPeriodicity.periodMs + extrema.periodMs) / 2;
        regularity = Math.min(elbowPeriodicity.regularity, 1 / extrema.ratio);
        methodAgreement = true;
      } else if (elbowPeriodicity.regularity >= 0.65) {
        periodMs = elbowPeriodicity.periodMs;
        regularity = elbowPeriodicity.regularity;
      } else if (extrema.ratio <= 1.3) {
        periodMs = extrema.periodMs;
        regularity = 1 / extrema.ratio;
      } else {
        return undefined;
      }
    } else if (elbowPeriodicity.periodic) {
      periodMs = elbowPeriodicity.periodMs;
      regularity = elbowPeriodicity.regularity;
    } else if (extrema) {
      periodMs = extrema.periodMs;
      regularity = 1 / extrema.ratio;
    }
    if (!periodMs) return undefined;

    const quality01 = clamp((elbowQuality - MIN_WINDOW_ELBOW_CONFIDENCE) / 0.35);
    const anti01 = clamp(-antiCorrelation / 0.7);
    const wrist01 = wristCoverage >= MIN_WRIST_COVERAGE ? clamp(wristCorrelation) : 0.5;
    const confidence01 = clamp(
      0.32 + 0.2 * quality01 + 0.15 * anti01 + 0.2 * clamp(regularity) + 0.08 * wrist01 + (methodAgreement ? 0.05 : 0),
    );
    return { periodMs, confidence01, measuredAtMs: latestAtMs };
  }
}

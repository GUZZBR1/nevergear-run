import type { Point3, PoseSnapshot } from './types.ts';
import { ArmCadenceTracker, type ArmCadenceMeasurement } from './armCadence.ts';
import { CadenceTracker, speedFromCadence, type CadenceResult } from './cadenceTracker.ts';
import type { TorsoVerticalSample } from './torsoVertical.ts';
import { isFinitePoint, landmarkConfidence, visibleImagePoint } from './math.ts';

type LocomotionGait = 'still' | 'walk' | 'run';

export interface RunnerForm {
  /** Optional channel visibility metadata; omitted means every channel is measured. */
  visibility?: { torso01: number; arms01: number; legs01: number };
  verticalBounce01: number;
  lateralSway01: number;
  armSwing01: number;
  kneeLift01: number;
  elbowBend01: number;
  torsoTwist: number;
}

export interface LocomotionReading {
  measuredAtMs: number;
  gait: LocomotionGait;
  cadenceSpm: number;
  cadenceConfidence01: number;
  stepPhaseRad: number;
  /** Capture time when stepPhaseRad was last integrated, and its current smoothed rate. */
  phaseUpdatedAtMs: number;
  phaseRateSpm: number;
  step?: 'left' | 'right';
  intensity01: number;
  form: RunnerForm;
  visibility: { torso01: number; arms01: number; legs01: number };
  coasting: boolean;
}

const FORM_WINDOW_MS = 1200;
const VERTICAL_BOUNCE_FULL_SW = 0.05;
const LATERAL_SWAY_FULL_SW = 0.06;
const ARM_SWING_FULL_SW = 0.25;
const KNEE_LIFT_FULL_SW = 0.15;
const FORM_MIN_CONFIDENCE = 0.4;

type FormWindowEntry = {
  t: number;
  vertical: number;
  lateral: number;
  leftWrist: number;
  leftElbow: number;
  rightWrist: number;
  rightElbow: number;
  knee: number;
};

/** One landmark per window: mixing wrist and elbow heights when a wrist flickers reads as huge swing. */
function armChannelRms(wrists: readonly number[], elbows: readonly number[], total: number): number {
  const finiteWrists = wrists.filter(Number.isFinite);
  if (finiteWrists.length >= Math.max(2, Math.ceil(total * 0.5))) return rmsCentered(finiteWrists);
  return rmsCentered(elbows);
}

function rmsCentered(values: readonly number[]): number {
  const finite = values.filter(Number.isFinite);
  if (finite.length < 2) return 0;
  const mean = finite.reduce((sum, value) => sum + value, 0) / finite.length;
  return Math.sqrt(finite.reduce((sum, value) => sum + (value - mean) ** 2, 0) / finite.length);
}

function jointCosine(
  previous: Point3 | undefined,
  joint: Point3 | undefined,
  next: Point3 | undefined,
): number | undefined {
  if (!isFinitePoint(previous) || !isFinitePoint(joint) || !isFinitePoint(next)) return undefined;
  const incoming = { x: joint.x - previous.x, y: joint.y - previous.y, z: joint.z - previous.z };
  const outgoing = { x: next.x - joint.x, y: next.y - joint.y, z: next.z - joint.z };
  const incomingLength = Math.hypot(incoming.x, incoming.y, incoming.z);
  const outgoingLength = Math.hypot(outgoing.x, outgoing.y, outgoing.z);
  if (incomingLength <= 1e-8 || outgoingLength <= 1e-8) return undefined;
  return (
    (incoming.x * outgoing.x + incoming.y * outgoing.y + incoming.z * outgoing.z) / (incomingLength * outgoingLength)
  );
}

function confidentWorld(snapshot: PoseSnapshot, index: number): Point3 | undefined {
  const point = snapshot.worldLandmarks[index];
  return isFinitePoint(point) && landmarkConfidence(point) >= FORM_MIN_CONFIDENCE ? point : undefined;
}

const WALK_MIN_SPM = 40;
const RUN_ENTER_SPM = 138;
const RUN_EXIT_SPM = 128;
const RUN_EXIT_HOLD_MS = 400;
const STILL_HOLD_MS = 500;
const PHASE_DECAY_HALF_LIFE_MS = 250;
const STEP_CORRECTION = 0.35;
/** One or two bad frames must not falsify a fresh cadence measurement into zero. */
const CADENCE_MEASUREMENT_COAST_MS = 400;
const ARM_MEASUREMENT_MIN_CONFIDENCE = 0.45;
/** Prediction may bridge a stride, but unobserved effort fades quickly instead of staying flat. */
const MEASUREMENT_FRESHNESS_HALF_LIFE_MS = 150;
/** Arm rhythm may carry an admitted run only for about one or two stride cycles after body evidence. */
const RUN_EVIDENCE_BRIDGE_MS = 900;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** A short circular correction toward the nearest footstep boundary, never a snap across the cycle. */
function correctedTowardStepBoundary(phase: number): number {
  const boundary = Math.round(phase / Math.PI) * Math.PI;
  return phase + (boundary - phase) * STEP_CORRECTION;
}

/**
 * Turns the torso cadence evidence into the game-facing locomotion state: gait, cadence confidence,
 * continuous stride phase, and cadence-led intensity. The analyzer owns no camera or rendering state;
 * every input is the current pose frame plus the shared torso sample.
 */
export class LocomotionAnalyzer {
  private readonly cadenceTracker = new CadenceTracker();
  private readonly armCadenceTracker = new ArmCadenceTracker();
  private cadenceMeasurement?: {
    spm: number;
    confidence01: number;
    measuredAtMs: number;
    updatedAtMs: number;
    source: CadenceResult['measurementSource'];
  };
  private supportedPace?: { spm: number; measuredAtMs: number };
  private gait: LocomotionGait = 'still';
  private belowRunSince?: number;
  private stillSince?: number;
  private phase = 0;
  private phaseAtMs?: number;
  private phaseRateSpm = 0;
  private formWindow: FormWindowEntry[] = [];
  private lastMeasuredAtMs?: number;

  update(
    sample: TorsoVerticalSample | undefined,
    snapshot: PoseSnapshot,
    nowMs: number,
    suspend = false,
    grounded = !suspend,
    jumped = false,
  ): { cadence: CadenceResult; measurement: CadenceResult; reading: LocomotionReading } {
    if (sample) this.lastMeasuredAtMs = sample.timestampMs;
    const torsoCadence = this.cadenceTracker.update(sample, nowMs, suspend, grounded, jumped);
    const armCadence = this.armCadenceTracker.update(snapshot, nowMs);
    const cadence = this.fuseCadence(torsoCadence, armCadence, nowMs, sample !== undefined);
    const measurementAgeMs =
      sample || this.lastMeasuredAtMs === undefined ? 0 : Math.max(0, nowMs - this.lastMeasuredAtMs);
    const freshness01 = 0.5 ** (measurementAgeMs / MEASUREMENT_FRESHNESS_HALF_LIFE_MS);
    this.updateGait(cadence, nowMs);
    this.updatePhase(cadence, nowMs, freshness01);

    const measured = this.measureForm(sample, snapshot, nowMs);
    const form = measured.form;
    const cadence01 = speedFromCadence(cadence.cadenceSpm);
    const formPower01 = 0.45 * form.verticalBounce01 + 0.35 * form.armSwing01 + 0.2 * form.kneeLift01;
    // Intensity is the instantaneous mechanical estimate. Temporal freshness is applied by the
    // race using measuredAtMs, keeping one owner for effort decay while phase prediction decays here.
    const intensity01 = this.gait === 'still' ? 0 : clamp01(cadence01 * (0.85 + 0.3 * formPower01));
    const cadenceConfidence01 = cadence.cadenceSpm <= 0 ? 0 : clamp01(cadence.measurementConfidence01);

    return {
      // Legacy controls consume the torso cadence exactly as before. The fused measurement below
      // belongs to locomotion only, so refining Athletics cannot silently change every other sport.
      cadence: torsoCadence,
      measurement: cadence,
      reading: {
        measuredAtMs: this.lastMeasuredAtMs ?? nowMs,
        gait: this.gait,
        cadenceSpm: cadence.cadenceSpm,
        cadenceConfidence01,
        stepPhaseRad: this.phase,
        phaseUpdatedAtMs: nowMs,
        phaseRateSpm: this.phaseRateSpm,
        step: cadence.step,
        intensity01,
        form,
        visibility: measured.visibility,
        coasting: !sample && cadence.cadenceSpm > 0,
      },
    };
  }

  /**
   * The torso channels decide whether locomotion is present; the arm oscillator can only measure
   * the pace of evidence that already exists. In particular, arm rhythm neither opens `running`
   * nor refreshes the cadence tracker's admission trust.
   */
  private fuseCadence(
    torso: CadenceResult,
    arm: ArmCadenceMeasurement,
    nowMs: number,
    torsoSamplePresent: boolean,
  ): CadenceResult {
    // Do not publish the default pace from a sub-threshold transient: before admission only an
    // independently measured stride/periodic/knee rhythm may appear. Otherwise the first non-zero
    // value is a one-frame bounce artifact followed by another zero.
    const corroboratedMeasurement =
      torso.measurementSource === 'stride' ||
      torso.measurementSource === 'periodic' ||
      torso.measurementSource === 'knee';
    const sustainedSomatic = torso.evidence.somatic && torso.evidence.somaticForMs >= 300;
    if (!torso.running && !torso.evidence.walking && !corroboratedMeasurement && !sustainedSomatic) {
      this.cadenceMeasurement = undefined;
      return {
        ...torso,
        cadenceSpm: 0,
        // The sprint control may still use the torso tracker's deliberate default pace; it is
        // just not published as a cadence measurement yet.
        speed01: torso.speed01,
        measurementSource: 'none',
        measurementConfidence01: 0,
      };
    }
    // Latched running admission is not enough: arm rhythm can refine a run only while somatic
    // evidence is current or within a bounded bridge after the last stride evidence. Lateral
    // weight transfer counts as current somatic evidence, but cannot open admission by itself.
    const explicitWalk = torso.measurementSource === 'walk';
    const currentRunEvidence = torso.evidence.somatic || torso.evidence.periodic || torso.evidence.knee;
    const currentSomaticEvidence = currentRunEvidence || torso.evidence.lateral;
    const recentRunEvidence =
      Number.isFinite(torso.evidence.lastStrideAtMs) && nowMs - torso.evidence.lastStrideAtMs <= RUN_EVIDENCE_BRIDGE_MS;
    const armRecent = arm.fresh || nowMs - arm.measuredAtMs <= CADENCE_MEASUREMENT_COAST_MS;
    const armUsable =
      armRecent &&
      (currentSomaticEvidence || recentRunEvidence) &&
      (!explicitWalk || currentRunEvidence) &&
      arm.cadenceSpm > 0 &&
      arm.confidence01 >= ARM_MEASUREMENT_MIN_CONFIDENCE;

    let measuredSpm = torso.cadenceSpm;
    let measuredConfidence01 = torso.measurementConfidence01;
    let measurementSource = torso.measurementSource;
    let measurementAtMs = nowMs;
    if (armUsable) {
      const torsoHasMeasurement = torso.cadenceSpm > 0 && torso.measurementConfidence01 >= 0.55;
      if (!torsoHasMeasurement) {
        const bridgingWithoutCurrentBodyEvidence = !currentSomaticEvidence && recentRunEvidence;
        const supportedSpm =
          this.supportedPace && nowMs - this.supportedPace.measuredAtMs <= RUN_EVIDENCE_BRIDGE_MS
            ? this.supportedPace.spm
            : undefined;
        // Once only the bounded post-stride bridge remains, arm rhythm may sustain or lower the
        // supported pace, but never raise it. Otherwise faster arm pumping becomes acceleration
        // precisely when the legs have stopped supplying evidence.
        measuredSpm =
          bridgingWithoutCurrentBodyEvidence && supportedSpm !== undefined
            ? Math.min(arm.cadenceSpm, supportedSpm)
            : arm.cadenceSpm;
        measuredConfidence01 = arm.confidence01;
        measurementSource = 'arm';
        // A held arm estimate does not become fresh evidence again. Keeping its original timestamp
        // lets it bridge dropout without nested coasting or extending a stopped run.
        measurementAtMs = arm.measuredAtMs;
      } else {
        const ratio = Math.max(torso.cadenceSpm, arm.cadenceSpm) / Math.min(torso.cadenceSpm, arm.cadenceSpm);
        if (ratio <= 1.3) {
          const weight = torso.measurementConfidence01 + arm.confidence01;
          measuredSpm = (torso.cadenceSpm * torso.measurementConfidence01 + arm.cadenceSpm * arm.confidence01) / weight;
          measuredConfidence01 = clamp01(Math.max(torso.measurementConfidence01, arm.confidence01) + 0.1);
          measurementSource = 'fused';
        }
        // A large torso/arm disagreement is evidence against frequency locking, not proof that the
        // legs secretly accelerated. Torso remains primary; confident arm rhythm cannot overrule it.
      }
    }

    let cadenceSpm = 0;
    let confidence01 = 0;
    let outputSource: CadenceResult['measurementSource'] = 'none';
    if (measuredSpm > 0) {
      const previous = this.cadenceMeasurement;
      const dtMs = previous ? Math.max(0, nowMs - previous.updatedAtMs) : 0;
      const alpha = previous && dtMs <= CADENCE_MEASUREMENT_COAST_MS ? 1 - Math.exp(-dtMs / 160) : 1;
      cadenceSpm = previous && alpha < 1 ? previous.spm + (measuredSpm - previous.spm) * alpha : measuredSpm;
      confidence01 =
        previous && alpha < 1
          ? previous.confidence01 + (measuredConfidence01 - previous.confidence01) * alpha
          : measuredConfidence01;
      outputSource = measurementSource;
      this.cadenceMeasurement = {
        spm: cadenceSpm,
        confidence01,
        measuredAtMs: measurementAtMs,
        updatedAtMs: nowMs,
        source: measurementSource,
      };
    } else {
      const held = this.cadenceMeasurement;
      const ageMs = held ? nowMs - held.measuredAtMs : Number.POSITIVE_INFINITY;
      const mayMaintain = torso.evidence.somatic || torso.evidence.walking || (torso.running && !torsoSamplePresent);
      if (held && mayMaintain && ageMs <= CADENCE_MEASUREMENT_COAST_MS) {
        cadenceSpm = held.spm;
        confidence01 = held.confidence01 * (1 - 0.35 * (ageMs / CADENCE_MEASUREMENT_COAST_MS));
        outputSource = held.source;
      } else {
        this.cadenceMeasurement = undefined;
      }
    }

    // The anti-acceleration ceiling is the pace athletes actually saw, not the smoother's newer
    // and potentially higher input. Arm-only frames deliberately do not refresh this cache.
    if (cadenceSpm > 0 && currentSomaticEvidence) {
      this.supportedPace = { spm: cadenceSpm, measuredAtMs: nowMs };
    }

    return {
      ...torso,
      cadenceSpm,
      // Keep the legacy control speed on torso evidence: arm-z measures cadence and intensity,
      // but must not extend or strengthen the sprint control channel by itself.
      speed01: torso.speed01,
      measurementSource: outputSource,
      measurementConfidence01: cadenceSpm > 0 ? clamp01(confidence01) : 0,
    };
  }

  private measureForm(
    sample: TorsoVerticalSample | undefined,
    snapshot: PoseSnapshot,
    nowMs: number,
  ): { form: RunnerForm; visibility: LocomotionReading['visibility'] } {
    if (sample) {
      const torsoMid = (sample.shoulders.left + sample.shoulders.right) / 2;
      const width = Math.max(sample.shoulders.width, 1e-6);
      const relative = (value: number) => (Number.isFinite(value) ? (value - torsoMid) / width : Number.NaN);
      this.formWindow.push({
        t: nowMs,
        vertical: torsoMid / width,
        lateral: sample.shoulders.x / width,
        leftWrist: relative(sample.shoulders.leftWrist),
        leftElbow: relative(sample.shoulders.leftElbow),
        rightWrist: relative(sample.shoulders.rightWrist),
        rightElbow: relative(sample.shoulders.rightElbow),
        knee: Number.isFinite(sample.shoulders.kneeDelta) ? sample.shoulders.kneeDelta / width : Number.NaN,
      });
    }
    this.formWindow = this.formWindow.filter((entry) => nowMs - entry.t <= FORM_WINDOW_MS);
    const verticalBounce01 = clamp01(
      rmsCentered(this.formWindow.map((entry) => entry.vertical)) / VERTICAL_BOUNCE_FULL_SW,
    );
    const lateralSway01 = clamp01(rmsCentered(this.formWindow.map((entry) => entry.lateral)) / LATERAL_SWAY_FULL_SW);
    const leftArmRms = armChannelRms(
      this.formWindow.map((entry) => entry.leftWrist),
      this.formWindow.map((entry) => entry.leftElbow),
      this.formWindow.length,
    );
    const rightArmRms = armChannelRms(
      this.formWindow.map((entry) => entry.rightWrist),
      this.formWindow.map((entry) => entry.rightElbow),
      this.formWindow.length,
    );
    const armSwing01 = clamp01((leftArmRms + rightArmRms) / 2 / ARM_SWING_FULL_SW);
    const kneeLift01 = clamp01(rmsCentered(this.formWindow.map((entry) => entry.knee)) / KNEE_LIFT_FULL_SW);

    const elbows: number[] = [];
    for (const [shoulder, elbow, wrist] of [
      [11, 13, 15],
      [12, 14, 16],
    ] as const) {
      const shoulderPoint = confidentWorld(snapshot, shoulder);
      const elbowPoint = confidentWorld(snapshot, elbow);
      const wristPoint = confidentWorld(snapshot, wrist);
      const cosine = jointCosine(shoulderPoint, elbowPoint, wristPoint);
      if (cosine !== undefined) elbows.push(clamp01((0.95 - cosine) / 0.95));
    }
    const elbowBend01 = elbows.length ? elbows.reduce((sum, value) => sum + value, 0) / elbows.length : 0;

    const leftShoulder = confidentWorld(snapshot, 11);
    const rightShoulder = confidentWorld(snapshot, 12);
    const shoulderSpan =
      leftShoulder && rightShoulder
        ? Math.hypot(leftShoulder.x - rightShoulder.x, leftShoulder.y - rightShoulder.y)
        : 0;
    const torsoTwist =
      leftShoulder && rightShoulder && shoulderSpan > 0.05
        ? Math.max(-1, Math.min(1, (leftShoulder.z - rightShoulder.z) / shoulderSpan))
        : 0;

    const armPoints: number[] = [13, 14, 15, 16].map((index) =>
      visibleImagePoint(snapshot.landmarks[index], 0.3) ? 1 : 0,
    );
    const arms01 = armPoints.reduce((sum, value) => sum + value, 0) / armPoints.length;
    const legsVisible = Boolean(
      sample &&
        Number.isFinite(sample.shoulders.kneeDelta) &&
        visibleImagePoint(snapshot.landmarks[23], 0.55) &&
        visibleImagePoint(snapshot.landmarks[24], 0.55) &&
        visibleImagePoint(snapshot.landmarks[25], 0.6) &&
        visibleImagePoint(snapshot.landmarks[26], 0.6),
    );

    const visibility = { torso01: sample ? 1 : 0, arms01, legs01: legsVisible ? 1 : 0 };
    return {
      form: { verticalBounce01, lateralSway01, armSwing01, kneeLift01, elbowBend01, torsoTwist, visibility },
      visibility,
    };
  }

  private updateGait(cadence: CadenceResult, nowMs: number): void {
    const spm = cadence.cadenceSpm;
    const runEvidence = spm >= RUN_ENTER_SPM && (cadence.running || cadence.evidence.periodic || cadence.evidence.knee);
    const walkEvidence = cadence.evidence.walking || (spm >= WALK_MIN_SPM && spm < RUN_ENTER_SPM);
    const movingEvidence = runEvidence || walkEvidence || spm > 0;

    if (runEvidence) {
      this.setGait('run');
      this.belowRunSince = this.stillSince = undefined;
      return;
    }
    if (this.gait === 'run') {
      if (!movingEvidence || spm <= 0) {
        this.belowRunSince = undefined;
        this.stillSince ??= nowMs;
        if (nowMs - this.stillSince >= STILL_HOLD_MS) this.setGait('still');
        return;
      }
      this.stillSince = undefined;
      // Walking seen with no run left in the body ends the run even inside the cadence hysteresis band.
      const onlyWalking = cadence.evidence.walking && !cadence.evidence.somatic;
      if (spm < RUN_EXIT_SPM || onlyWalking) {
        this.belowRunSince ??= nowMs;
        if (nowMs - this.belowRunSince >= RUN_EXIT_HOLD_MS) this.setGait('walk');
      } else {
        this.belowRunSince = undefined;
      }
      return;
    }
    this.belowRunSince = undefined;
    if (walkEvidence) {
      this.setGait('walk');
      this.stillSince = undefined;
      return;
    }
    this.stillSince ??= nowMs;
    if (nowMs - this.stillSince >= STILL_HOLD_MS) this.setGait('still');
  }

  private setGait(gait: LocomotionGait): void {
    if (this.gait === gait) return;
    this.gait = gait;
  }

  private updatePhase(cadence: CadenceResult, nowMs: number, freshness01 = 1): void {
    const previousAt = this.phaseAtMs;
    const dtMs = previousAt === undefined ? 0 : Math.max(0, nowMs - previousAt);
    this.phaseAtMs = nowMs;
    if (dtMs > 0) {
      if (cadence.cadenceSpm > 0) {
        const alpha = 1 - Math.exp(-dtMs / 180);
        this.phaseRateSpm += (cadence.cadenceSpm * freshness01 - this.phaseRateSpm) * alpha;
      } else {
        this.phaseRateSpm *= 0.5 ** (dtMs / PHASE_DECAY_HALF_LIFE_MS);
      }
      if (this.phaseRateSpm > 1) this.phase += Math.PI * (this.phaseRateSpm / 60) * (dtMs / 1000);
    }
    if (cadence.step) this.phase = correctedTowardStepBoundary(this.phase);
  }

  reset(): void {
    this.cadenceTracker.reset();
    this.armCadenceTracker.reset();
    this.cadenceMeasurement = undefined;
    this.supportedPace = undefined;
    this.gait = 'still';
    this.belowRunSince = this.stillSince = this.phaseAtMs = undefined;
    this.phase = 0;
    this.phaseRateSpm = 0;
    this.formWindow = [];
    this.lastMeasuredAtMs = undefined;
  }
}

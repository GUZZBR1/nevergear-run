export type TrackingState = 'calibrating' | 'tracked' | 'degraded' | 'lost';

export interface Point3 {
  x: number;
  y: number;
  z: number;
  visibility?: number;
  presence?: number;
}

export interface PoseSnapshot {
  timestampMs: number;
  landmarks: readonly Point3[];
  worldLandmarks: readonly Point3[];
  trackingState: TrackingState;
  bodyConfidence: number;
  /** x and y are normalized separately, so image lengths need the frame's aspect ratio. */
  frameWidth: number;
  frameHeight: number;
}

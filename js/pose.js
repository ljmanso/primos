// MediaPipe Pose wrapper. The model and wasm files are vendored under
// vendor/mediapipe so the game works fully offline.

import { PoseLandmarker, FilesetResolver } from '../vendor/mediapipe/vision_bundle.mjs';
import { landmarkToCanvas } from './camera.js';
import { log } from './diag.js';

let landmarkerPromise = null;

async function createLandmarker() {
  const vision = await FilesetResolver.forVisionTasks('vendor/mediapipe/wasm');
  const make = (delegate) =>
    PoseLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: 'vendor/mediapipe/pose_landmarker_lite.task',
        delegate,
      },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
  try {
    return await make('GPU');
  } catch (e) {
    console.warn('GPU pose delegate failed, falling back to CPU:', e);
    return await make('CPU');
  }
}

export function getPoseLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = createLandmarker();
    // allow retry on next call if loading failed
    landmarkerPromise.catch(() => {
      landmarkerPromise = null;
    });
  }
  return landmarkerPromise;
}

export class PoseTracker {
  constructor(landmarker) {
    this.landmarker = landmarker;
    this.lastResult = null;
    this.lastTimestamp = -1;
    this.minInterval = 33; // ms between detections; adapts to machine speed
    this.errorCount = 0;   // consecutive detection failures
    this.lastError = null;
    this.lastSuccessT = 0; // performance.now() of the last successful detection
    this.detectionSeq = 0; // increments on every successful detection
  }

  // detectForVideo is synchronous in VIDEO mode; timestamps must increase.
  // If detection is slow (weak GPU / CPU fallback), we run it less often so
  // the game loop stays responsive. Stale results are dropped: frozen
  // landmarks are worse than no landmarks (they make avatars fly on old data).
  update(video) {
    const now = performance.now();
    if (now - this.lastTimestamp < this.minInterval) return;
    this.lastTimestamp = now;

    if (this.lastResult && this.lastSuccessT && now - this.lastSuccessT > 2000) {
      this.lastResult = null;
    }

    const t0 = performance.now();
    try {
      this.lastResult = this.landmarker.detectForVideo(video, now);
      this.detectionSeq++;
      this.errorCount = 0;
      this.lastError = null;
      this.lastSuccessT = performance.now();
    } catch (e) {
      this.errorCount++;
      this.lastError = String((e && e.message) || e);
      log('detect-error', { count: this.errorCount, message: this.lastError });
      if (this.errorCount >= 20) {
        this.lastResult = null;
      }
    }
    const cost = performance.now() - t0;
    this.minInterval = Math.min(200, Math.max(33, cost * 2));
  }
}

export const LM = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftWrist: 15,
  rightWrist: 16,
  leftHip: 23,
  rightHip: 24,
};

// Extracts the metrics the games need from a pose result.
// Returns null when no usable pose is visible.
export function getBodyMetrics(landmarks) {
  if (!landmarks || landmarks.length === 0) return null;
  const lm = landmarks[0];
  const visible = (i) => lm[i] && (lm[i].visibility === undefined || lm[i].visibility > 0.5);
  if (!visible(LM.leftHip) || !visible(LM.rightHip)) return null;

  const hipY = (lm[LM.leftHip].y + lm[LM.rightHip].y) / 2;
  const hipX = (lm[LM.leftHip].x + lm[LM.rightHip].x) / 2;

  let torso = 0.15;
  if (visible(LM.leftShoulder) && visible(LM.rightShoulder)) {
    const shoulderY = (lm[LM.leftShoulder].y + lm[LM.rightShoulder].y) / 2;
    torso = Math.abs(hipY - shoulderY);
  }
  return { hipX, hipY, torso: Math.max(torso, 0.05) };
}

export const HAND_LANDMARKS = [15, 16, 17, 18, 19, 20, 21, 22];
export const WRIST_LANDMARKS = [15, 16];

// Visible hand points (wrists + hands) of a single pose, in normalized
// image coordinates. idx is the landmark index.
export function getHandPoints(pose) {
  if (!pose) return [];
  const pts = [];
  for (const i of HAND_LANDMARKS) {
    const lm = pose[i];
    if (lm && (lm.visibility === undefined || lm.visibility > 0.5)) {
      pts.push({ idx: i, x: lm.x, y: lm.y, isWrist: WRIST_LANDMARKS.includes(i) });
    }
  }
  return pts;
}

// Per-hand info for a single pose: elbow, wrist and visible finger
// points, in normalized image coordinates. side is the person's own
// left/right. elbow is null when not visible. minVisibility overrides
// the default 0.5 wrist/finger visibility threshold: games that must
// reject phantom limbs (MediaPipe reports high visibility for out-of-
// frame or occluded arms) pass a stricter value.
export function getHands(pose, minVisibility = 0.5) {
  if (!pose) return [];
  const defs = [
    { elbow: 13, wrist: 15, fingers: [17, 18, 19], side: 'left' },
    { elbow: 14, wrist: 16, fingers: [20, 21, 22], side: 'right' },
  ];
  const visible = (p) => p && (p.visibility === undefined || p.visibility > minVisibility);
  const hands = [];
  for (const d of defs) {
    const w = pose[d.wrist];
    if (!visible(w)) continue;
    const e = pose[d.elbow];
    hands.push({
      side: d.side,
      wrist: { x: w.x, y: w.y, visibility: w.visibility },
      elbow: visible(e) ? { x: e.x, y: e.y } : null,
      fingers: d.fingers.map((i) => pose[i]).filter(visible).map((p) => ({ x: p.x, y: p.y })),
    });
  }
  return hands;
}

export const SKELETON_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [15, 17], [16, 18],
];

// Draws the pose skeleton on the canvas (mirrored, like the video).
export function drawSkeleton(ctx, pose, rect, scale = 1) {
  if (!pose || !rect) return;
  const pts = pose.map((p) => landmarkToCanvas(p, rect));
  ctx.strokeStyle = '#00ffcc';
  ctx.lineWidth = 4 * scale;
  ctx.lineCap = 'round';
  for (const [a, b] of SKELETON_CONNECTIONS) {
    if (!pts[a] || !pts[b]) continue;
    ctx.beginPath();
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
    ctx.stroke();
  }
  ctx.fillStyle = '#ffcc00';
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 5 * scale, 0, Math.PI * 2);
    ctx.fill();
  }
}

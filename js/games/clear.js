// Bubble Pop: pop the bubbles with your hands. Uses MediaPipe pose
// landmarks (wrists and hands) - moving other body parts does nothing.
// Press S to toggle the skeleton overlay, Esc for the menu.

import {
  getPoseLandmarker,
  PoseTracker,
  getHandPoints,
  getHands,
  drawSkeleton as drawSkeletonOverlay,
} from '../pose.js';
import { computeContainRect, drawVideoMirrored, landmarkToCanvas } from '../camera.js';
import * as audio from '../audio.js';

// ---------- tuning ----------
const HAND_RADIUS = 26;      // px at 720p; how big the hands are for popping
const SPAWN_CLEARANCE = 1.6; // new bubbles stay this many radii away from hands
const POSE_LOST_GRACE = 1.0; // seconds before the "can't see you" warning
const WAVE_DELAY = 1.8;      // seconds between waves
const INTRO_TIME = 3.5;      // seconds the intro hint stays on screen
const FIST_HAND_SCALE = 0.9;    // fist radius vs hand length (wrist -> fingers)
const FIST_FOREARM_SCALE = 0.6; // fallback sizing when fingers are not visible
const FIST_MIN = 24;            // fist radius clamps, px at 720p
const FIST_MAX = 160;
const FIST_SMOOTHING = 14;      // higher = snappier, lower = smoother fist motion
const FIST_DROPOUT_FRAMES = 6;  // frames a fist survives a landmark-visibility dropout
const EFFECTOR_OFFSET = 0.1;    // sprite center sits this fraction of the forearm length past the wrist

// Distance from point (px, py) to the segment (x1, y1)-(x2, y2).
// Used so a fast-moving hand still pops bubbles it sweeps through.
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

// ---- hand sprites ----
// Each skin draws in local space: the fist points along +x (the direction
// from wrist to fingers), unit radius ~1, cuff/wristband at -x.
// withFistTransform handles placement, rotation, mirroring and scaling.

function withFistTransform(ctx, f, draw) {
  ctx.save();
  ctx.translate(f.x, f.y);
  ctx.rotate(f.angle);
  if (f.side === 'left') ctx.scale(1, -1); // mirror so thumbs face inward
  ctx.scale(f.size, f.size);
  ctx.lineJoin = 'round';
  draw();
  ctx.restore();
}

function drawHulkSkin(ctx) {
  // Purple wrist band.
  ctx.fillStyle = '#5b2a86';
  ctx.strokeStyle = '#3d1c5c';
  ctx.lineWidth = 0.07;
  ctx.beginPath();
  ctx.ellipse(-0.8, 0, 0.32, 0.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Fist body.
  ctx.fillStyle = '#3e9b4f';
  ctx.strokeStyle = '#2c6e3a';
  ctx.lineWidth = 0.08;
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.85, 0.68, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Four curled fingers on the leading edge.
  ctx.fillStyle = '#4cb35f';
  for (let i = 0; i < 4; i++) {
    const fy = -0.42 + i * 0.28;
    ctx.beginPath();
    ctx.arc(0.6, fy, 0.19, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Thumb folded across the lower half.
  ctx.beginPath();
  ctx.ellipse(0.05, 0.48, 0.36, 0.19, -0.45, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Knuckle dimples.
  ctx.fillStyle = 'rgba(44, 110, 58, 0.55)';
  for (let i = 0; i < 4; i++) {
    const fy = -0.42 + i * 0.28;
    ctx.beginPath();
    ctx.arc(0.66, fy, 0.07, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawWolverineSkin(ctx) {
  // Yellow cuff.
  ctx.fillStyle = '#f2c230';
  ctx.strokeStyle = '#b8860b';
  ctx.lineWidth = 0.07;
  ctx.beginPath();
  ctx.ellipse(-0.8, 0, 0.32, 0.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Blue glove body.
  ctx.fillStyle = '#2a4d8f';
  ctx.strokeStyle = '#1c3360';
  ctx.lineWidth = 0.08;
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.85, 0.68, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Knuckle bumps.
  ctx.fillStyle = '#3a63b8';
  for (let i = 0; i < 4; i++) {
    const fy = -0.42 + i * 0.28;
    ctx.beginPath();
    ctx.arc(0.6, fy, 0.19, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Thumb.
  ctx.beginPath();
  ctx.ellipse(0.05, 0.48, 0.36, 0.19, -0.45, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Three adamantium claws extending from the knuckles.
  for (let i = 0; i < 3; i++) {
    const cy = -0.32 + i * 0.32;
    const grad = ctx.createLinearGradient(0.6, 0, 2.0, 0);
    grad.addColorStop(0, '#e8e8f0');
    grad.addColorStop(1, '#9a9aa8');
    ctx.fillStyle = grad;
    ctx.strokeStyle = '#6a6a78';
    ctx.lineWidth = 0.05;
    ctx.beginPath();
    ctx.moveTo(0.55, cy - 0.09);
    ctx.lineTo(1.95, cy - 0.02);
    ctx.lineTo(2.05, cy);
    ctx.lineTo(1.95, cy + 0.02);
    ctx.lineTo(0.55, cy + 0.09);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
}

function drawRobotSkin(ctx) {
  // Hazard wrist band.
  ctx.fillStyle = '#f2c230';
  ctx.strokeStyle = '#8a6d1a';
  ctx.lineWidth = 0.07;
  ctx.beginPath();
  ctx.ellipse(-0.8, 0, 0.32, 0.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#3a3a3a';
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath();
    ctx.ellipse(-0.8 + i * 0.18, 0, 0.05, 0.5, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Metal body with a panel line.
  ctx.fillStyle = '#9aa5b1';
  ctx.strokeStyle = '#5c6670';
  ctx.lineWidth = 0.08;
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.85, 0.68, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#7a828c';
  ctx.lineWidth = 0.05;
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.55, 0.42, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Glowing palm core.
  const glow = ctx.createRadialGradient(0, 0, 0.05, 0, 0, 0.3);
  glow.addColorStop(0, '#bfefff');
  glow.addColorStop(0.5, '#39c0ff');
  glow.addColorStop(1, 'rgba(57, 192, 255, 0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(0, 0, 0.3, 0, Math.PI * 2);
  ctx.fill();

  // Segmented metal fingers with rivets.
  for (let i = 0; i < 4; i++) {
    const fy = -0.42 + i * 0.28;
    ctx.fillStyle = '#b8c2cc';
    ctx.strokeStyle = '#5c6670';
    ctx.lineWidth = 0.06;
    ctx.beginPath();
    ctx.roundRect(0.45, fy - 0.11, 0.45, 0.22, 0.08);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#5c6670';
    ctx.beginPath();
    ctx.arc(0.62, fy, 0.045, 0, Math.PI * 2);
    ctx.fill();
  }

  // Thumb plate.
  ctx.fillStyle = '#b8c2cc';
  ctx.strokeStyle = '#5c6670';
  ctx.lineWidth = 0.06;
  ctx.beginPath();
  ctx.roundRect(-0.15, 0.35, 0.5, 0.22, 0.08);
  ctx.fill();
  ctx.stroke();
}

const HAND_SKINS = {
  hulk: drawHulkSkin,
  wolverine: drawWolverineSkin,
  robot: drawRobotSkin,
};
const SKIN_ORDER = ['hulk', 'wolverine', 'robot'];
const HAND_SKIN = 'hulk'; // default skin; press H in game to cycle, or ?skin=robot in the URL

export class ClearGame {
  constructor({ video, canvas, onExit }) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onExit = onExit;
    this.W = canvas.width;
    this.H = canvas.height;

    this.cleanCanvas = document.createElement('canvas');
    this.cleanCanvas.width = this.W;
    this.cleanCanvas.height = this.H;
    this.cleanCtx = this.cleanCanvas.getContext('2d');

    this.state = 'loading'; // loading | wait-pose | playing | error
    this.statusText = 'Loading pose model...';
    this.tracker = null;
    this.hands = [];          // {idx, x, y, isWrist} in canvas pixels
    this.fists = [];          // {x, y, angle, size, side} for the hand sprites
    this.skin = HAND_SKIN;
    const skinParam = new URLSearchParams(location.search).get('skin');
    if (SKIN_ORDER.includes(skinParam)) this.skin = skinParam;
    this.prevHandPos = new Map(); // landmark idx -> previous canvas position
    this.lastLandmarks = null;
    this.poseLostT = 0;
    this.showSkeleton = false;

    this.bubbles = [];
    this.particles = [];
    this.score = 0;
    this.wave = 0;
    this.waveTimer = 0;
    this.introT = 0;
    this.running = false;
    this.lastT = 0;
    this.rect = null;
    this.loop = this.loop.bind(this);
    this.boundKey = (e) => {
      if (e.key === 's' || e.key === 'S') this.showSkeleton = !this.showSkeleton;
      if (e.key === 'h' || e.key === 'H') {
        const i = SKIN_ORDER.indexOf(this.skin);
        this.skin = SKIN_ORDER[(i + 1) % SKIN_ORDER.length];
      }
    };
  }

  async start() {
    this.running = true;
    window.addEventListener('keydown', this.boundKey);
    this.lastT = performance.now();
    requestAnimationFrame(this.loop);
    try {
      const landmarker = await getPoseLandmarker();
      if (!this.running) return;
      this.tracker = new PoseTracker(landmarker);
      this.state = 'wait-pose';
    } catch (e) {
      this.state = 'error';
      this.statusText = 'Could not load the pose model: ' + e.message;
    }
  }

  stop() {
    this.running = false;
    window.removeEventListener('keydown', this.boundKey);
  }

  onResize(w, h) {
    const sx = w / this.W;
    const sy = h / this.H;
    this.W = w;
    this.H = h;
    this.cleanCanvas.width = w;
    this.cleanCanvas.height = h;
    this.rect = null; // recomputed on the next frame
    for (const b of this.bubbles) {
      b.x *= sx;
      b.y *= sy;
      b.r *= Math.min(sx, sy);
    }
    this.particles = [];
    this.prevHandPos.clear();
  }

  handRadius() {
    return HAND_RADIUS * (this.H / 720);
  }

  loop(t) {
    if (!this.running) return;
    const dt = Math.min((t - this.lastT) / 1000, 0.05);
    this.lastT = t;
    this.update(dt);
    this.render();
    requestAnimationFrame(this.loop);
  }

  update(dt) {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (vw && vh) {
      this.rect = computeContainRect(vw, vh, this.W, this.H);
    }
    if (this.tracker && vw) {
      this.tracker.update(this.video);
    }

    // Debug hook for automated tests: inject fake landmarks.
    const fake = window.__PRIMOS_FAKE_LM;
    const result = fake ? { landmarks: [fake] } : this.tracker ? this.tracker.lastResult : null;
    const landmarks = result && result.landmarks ? result.landmarks[0] : null;
    this.lastLandmarks = landmarks || null;

    // Hand positions in canvas pixels.
    this.hands = [];
    if (landmarks && this.rect) {
      for (const p of getHandPoints(landmarks)) {
        const c = landmarkToCanvas(p, this.rect);
        this.hands.push({ idx: p.idx, x: c.x, y: c.y, isWrist: p.isWrist });
      }
    }
    const poseVisible = this.hands.length > 0;
    this.poseLostT = poseVisible ? 0 : this.poseLostT + dt;

    // Hulk fists: oriented along the forearm (elbow -> wrist) and sized
    // proportionally to forearm length, so they match the player's arm on
    // screen at any distance from the camera. Smoothed over time to hide
    // landmark jitter.
    const fistTargets = [];
    if (landmarks && this.rect) {
      const S = this.H / 720;
      for (const h of getHands(landmarks)) {
        if (!h.elbow) continue; // the forearm is needed for orientation and size
        const w = landmarkToCanvas(h.wrist, this.rect);
        const e = landmarkToCanvas(h.elbow, this.rect);
        const dx = w.x - e.x;
        const dy = w.y - e.y;
        const forearm = Math.hypot(dx, dy);
        if (forearm < 1) continue;
        const angle = Math.atan2(dy, dx);
        // Size from the hand itself (wrist -> fingers) when the fingers are
        // visible, otherwise fall back to forearm length. The clamps are
        // generous so the sprite truly tracks the player's hand size on screen.
        let measure = forearm * FIST_FOREARM_SCALE;
        if (h.fingers.length) {
          const pts = h.fingers.map((p) => landmarkToCanvas(p, this.rect));
          const handSpread = Math.max(...pts.map((p) => Math.hypot(p.x - w.x, p.y - w.y)));
          if (handSpread > 1) measure = handSpread * FIST_HAND_SCALE;
        }
        const size = Math.min(FIST_MAX * S, Math.max(FIST_MIN * S, measure));
        // Place the sprite past the wrist, along the elbow->wrist direction,
        // at EFFECTOR_OFFSET of the forearm length beyond the wrist.
        const offset = forearm * EFFECTOR_OFFSET;
        fistTargets.push({
          side: h.side,
          x: w.x + Math.cos(angle) * offset,
          y: w.y + Math.sin(angle) * offset,
          angle,
          size,
        });
      }
    }
    const k = Math.min(1, dt * FIST_SMOOTHING);
    const smoothed = [];
    for (const t of fistTargets) {
      const prev = this.fists.find((f) => f.side === t.side);
      if (!prev) {
        smoothed.push(t);
        continue;
      }
      let da = t.angle - prev.angle;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      smoothed.push({
        side: t.side,
        x: prev.x + (t.x - prev.x) * k,
        y: prev.y + (t.y - prev.y) * k,
        angle: prev.angle + da * k,
        size: prev.size + (t.size - prev.size) * k,
      });
    }
    // Carry over the last known fist for a side whose target dropped out
    // this frame (landmark visibility flicker): rebuilding only from
    // current targets made the sprite blink out and teleport on reappear.
    // The grace is counted in frames, so a genuinely lowered hand still
    // disappears after FIST_DROPOUT_FRAMES frames.
    for (const t of smoothed) t.missed = 0;
    for (const prev of this.fists) {
      if (smoothed.some((f) => f.side === prev.side)) continue;
      prev.missed = (prev.missed || 0) + 1;
      if (prev.missed <= FIST_DROPOUT_FRAMES) smoothed.push(prev);
    }
    this.fists = smoothed;

    if (this.state === 'wait-pose' && poseVisible) {
      this.state = 'playing';
      this.introT = INTRO_TIME;
    }

    // Background: mirrored camera image, dimmed.
    if (vw && vh && this.rect) {
      this.cleanCtx.fillStyle = '#10102a';
      this.cleanCtx.fillRect(0, 0, this.W, this.H);
      drawVideoMirrored(this.cleanCtx, this.video, this.rect);
      this.ctx.drawImage(this.cleanCanvas, 0, 0);
      this.ctx.fillStyle = 'rgba(10, 10, 40, 0.30)';
      this.ctx.fillRect(0, 0, this.W, this.H);
    } else {
      this.ctx.fillStyle = '#10102a';
      this.ctx.fillRect(0, 0, this.W, this.H);
    }
    if (this.introT > 0) this.introT -= dt;

    if (this.state === 'playing') {
      if (!this.bubbles.length && this.rect && this.waveTimer <= 0) {
        this.nextWave();
      }
      if (this.waveTimer > 0) {
        this.waveTimer -= dt;
        if (this.waveTimer <= 0) this.nextWave();
      } else {
        const handR = this.handRadius();
        for (const b of this.bubbles) {
          if (b.popped) continue;
          for (const h of this.hands) {
            const prev = this.prevHandPos.get(h.idx);
            const d = prev
              ? distToSegment(b.x, b.y, prev.x, prev.y, h.x, h.y)
              : Math.hypot(h.x - b.x, h.y - b.y);
            if (d < b.r + handR) {
              this.popBubble(b);
              break;
            }
          }
        }
        if (this.bubbles.length && this.bubbles.every((b) => b.popped)) {
          this.waveTimer = WAVE_DELAY;
          audio.success();
        }
      }
    }

    // Remember hand positions for swept (fast movement) pop detection.
    this.prevHandPos.clear();
    for (const h of this.hands) {
      this.prevHandPos.set(h.idx, { x: h.x, y: h.y });
    }

    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 400 * dt;
      p.life -= dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
  }

  nextWave() {
    this.wave++;
    // Lay bubbles out inside the visible camera image so every bubble
    // is reachable by moving in front of the camera.
    const rect = this.rect || { x: 0, y: 0, w: this.W, h: this.H };
    const cols = Math.min(2 + this.wave, 6);
    const rows = Math.min(1 + Math.ceil(this.wave / 2), 4);
    const marginX = rect.w * 0.06;
    const marginY = rect.h * 0.08;
    const cellW = (rect.w - 2 * marginX) / cols;
    const cellH = (rect.h - 2 * marginY) / rows;
    const baseR = Math.min(cellW, cellH) * 0.36;
    const handR = this.handRadius();
    this.bubbles = [];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        let x = 0;
        let y = 0;
        let r = baseR;
        // Re-roll a few times so bubbles don't spawn on top of a hand
        // (which would pop instantly without the player doing anything).
        for (let tries = 0; tries < 8; tries++) {
          x = rect.x + marginX + cellW * (col + 0.5) + (Math.random() - 0.5) * cellW * 0.3;
          y = rect.y + marginY + cellH * (row + 0.5) + (Math.random() - 0.5) * cellH * 0.3;
          r = baseR * (0.85 + Math.random() * 0.3);
          const clearance = (r + handR) * SPAWN_CLEARANCE;
          if (!this.hands.some((h) => Math.hypot(h.x - x, h.y - y) < clearance)) break;
        }
        // Final safety: if still within reach of a hand, push the bubble
        // directly away from it, then keep it inside the camera image.
        // Repeat because the clamp can undo the push (a hand at the rect
        // edge pushes outward, the clamp pulls back in); if no spot clear
        // of every hand exists, skip the bubble rather than spawn one that
        // pops instantly without the player doing anything.
        let clear = false;
        for (let attempt = 0; attempt < 4 && !clear; attempt++) {
          for (const h of this.hands) {
            const dx = x - h.x;
            const dy = y - h.y;
            const d = Math.hypot(dx, dy);
            const minD = (r + handR) * SPAWN_CLEARANCE;
            if (d < minD) {
              const ux = d > 0.001 ? dx / d : 1;
              const uy = d > 0.001 ? dy / d : 0;
              x = h.x + ux * minD;
              y = h.y + uy * minD;
            }
          }
          x = Math.max(rect.x + r, Math.min(rect.x + rect.w - r, x));
          y = Math.max(rect.y + r, Math.min(rect.y + rect.h - r, y));
          clear = !this.hands.some((h) => Math.hypot(h.x - x, h.y - y) < r + handR);
        }
        if (!clear) continue; // no spot clear of every hand: skip this bubble
        this.bubbles.push({ x, y, r, hue: Math.floor(Math.random() * 360), popped: false });
      }
    }
  }

  popBubble(b) {
    b.popped = true;
    this.score++;
    audio.pop();
    for (let i = 0; i < 10; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 100 + Math.random() * 250;
      this.particles.push({
        x: b.x,
        y: b.y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 100,
        life: 0.4 + Math.random() * 0.3,
        maxLife: 0.7,
        hue: b.hue,
        r: 3 + Math.random() * 5,
      });
    }
  }

  render() {
    const ctx = this.ctx;
    const S = this.H / 720;

    for (const b of this.bubbles) {
      if (b.popped) continue;
      const g = ctx.createRadialGradient(b.x - b.r * 0.35, b.y - b.r * 0.4, b.r * 0.1, b.x, b.y, b.r);
      g.addColorStop(0, `hsla(${b.hue}, 100%, 88%, 0.95)`);
      g.addColorStop(0.65, `hsla(${b.hue}, 90%, 62%, 0.55)`);
      g.addColorStop(1, `hsla(${b.hue}, 90%, 50%, 0.30)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `hsla(${b.hue}, 100%, 90%, 0.8)`;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.beginPath();
      ctx.ellipse(b.x - b.r * 0.35, b.y - b.r * 0.4, b.r * 0.18, b.r * 0.12, -0.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Hand sprites imprinted on the player's hands.
    const drawSkin = HAND_SKINS[this.skin] || HAND_SKINS.hulk;
    for (const f of this.fists) {
      withFistTransform(ctx, f, () => drawSkin(ctx));
    }

    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = `hsl(${p.hue}, 95%, 65%)`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (this.showSkeleton && this.lastLandmarks && this.rect) {
      drawSkeletonOverlay(ctx, this.lastLandmarks, this.rect, S);
    }

    this.drawText('Score: ' + this.score, 24, 42 * S, 36 * S, '#ffffff', 'left');
    this.drawText('Wave ' + this.wave, this.W - 24, 42 * S, 36 * S, '#ffffff', 'right');

    const cx = this.W / 2;
    const cy = this.H / 2;
    if (this.state === 'loading' || this.state === 'error') {
      this.drawPanel(cx, cy, 620 * S, 140 * S);
      this.drawText(this.statusText, cx, cy, 28 * S);
    } else if (
      this.state === 'wait-pose' ||
      (this.state === 'playing' && this.poseLostT > POSE_LOST_GRACE)
    ) {
      this.drawPanel(cx, cy, 660 * S, 210 * S);
      this.drawText('Step in front of the camera!', cx, cy - 35 * S, 36 * S, '#ffe66d');
      this.drawText('I need to see your hands.', cx, cy + 20 * S, 26 * S);
    } else if (this.waveTimer > 0) {
      this.drawText('Wave clear!', cx, cy - 30 * S, 64 * S, '#ffe66d');
      this.drawText('Get ready for more!', cx, cy + 40 * S, 32 * S, '#ffffff');
    } else if (this.introT > 0) {
      ctx.globalAlpha = Math.min(1, this.introT);
      this.drawText('Pop the bubbles with your hands!', cx, cy, 48 * S, '#ffe66d');
      ctx.globalAlpha = 1;
    }
  }

  drawPanel(cx, cy, w, h) {
    const ctx = this.ctx;
    const S = this.H / 720;
    ctx.fillStyle = 'rgba(20, 20, 50, 0.75)';
    ctx.beginPath();
    ctx.roundRect(cx - w / 2, cy - h / 2, w, h, 24 * S);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 3 * S;
    ctx.stroke();
  }

  drawText(text, x, y, size, color, align = 'center') {
    const ctx = this.ctx;
    ctx.font = `bold ${size}px "Comic Sans MS", "Chalkboard SE", system-ui, sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(2, size / 8);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
}

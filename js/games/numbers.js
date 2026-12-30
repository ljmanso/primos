// Find 6 & 7: a pointing game controlled by both hands.
// Many digits appear on screen, among them a single 6 and a single 7.
// The kid points one hand at the 6 and the other at the 7 at the same
// time; holding both for a moment solves the round. The camera feed is
// NOT drawn - only a cartoon depiction of the character built from the
// pose landmarks, so the kid sees their own hands on screen.
// Stages get harder: more digits, smaller 6/7, and target colors that
// blend into the background.
//
// Debug hooks for automated tests: window.__PRIMOS_FAKE_LM (fake pose),
// game.debugStage (force a stage), game.numbers (the current round).

import {
  getPoseLandmarker,
  PoseTracker,
  getHands,
} from '../pose.js';
import { computeContainRect, landmarkToCanvas } from '../camera.js';
import { log } from '../diag.js';
import * as audio from '../audio.js';

// ---------- tuning (adjust these for your kid) ----------
const DWELL_TIME = 0.5;        // seconds both targets must be pointed at
const ROUNDS_PER_STAGE = 3;    // solved rounds before the stage advances
const MAX_STAGE = 6;
const HAND_SLACK = 26;         // px at 720p of extra hover radius around a digit
const POSE_LOST_GRACE = 1.0;   // seconds before showing the "I can't see you" warning
const TELEMETRY_INTERVAL = 0.1;
const SOLVED_PAUSE = 1.5;      // seconds between a solved round and the next
const NUMBER_ALPHA = 0.8;      // digits draw in front of the character, slightly transparent

const OTHER_DIGITS = ['0', '1', '2', '3', '4', '5', '8', '9'];

// Stage themes: background gradient, ink color and digit palette.
const THEMES = [
  { name: 'Dehesa', bgTop: '#f6e8b1', bgBottom: '#c9b458', ink: '#5b4a1f', contrast: '#5b4a1f',
    palette: ['#e52521', '#2a4bd7', '#8338ec', '#ff7b00', '#0f8b3d'] },
  { name: 'Snow', bgTop: '#e8f0fa', bgBottom: '#a8bede', ink: '#2b3a55', contrast: '#1f3a5f',
    palette: ['#e52521', '#2a4bd7', '#8338ec', '#ff7b00', '#0f8b3d'] },
  { name: 'Volcano', bgTop: '#7a2a18', bgBottom: '#2b1420', ink: '#ffd9a0', contrast: '#ffffff',
    palette: ['#ffd54a', '#ff8fa3', '#9bf0e7', '#ff7b00', '#c77dff'] },
  { name: 'Park', bgTop: '#dff3fd', bgBottom: '#8fd06a', ink: '#1f4d2e', contrast: '#1f4d2e',
    palette: ['#e52521', '#2a4bd7', '#8338ec', '#ff7b00', '#5b4a1f'] },
];

function mixHex(a, b, t) {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  const c = pa.map((v, i) => Math.round(v + (pb[i] - v) * t));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

// Distance from point (px, py) to the segment (x1, y1)-(x2, y2).
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export class NumbersGame {
  constructor({ video, canvas, onExit }) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onExit = onExit;
    this.W = canvas.width;
    this.H = canvas.height;
    this.S = this.H / 720;

    this.state = 'loading'; // loading | wait-pose | playing | error
    this.statusText = 'Loading pose model...';
    this.tracker = null;

    this.stage = 1;
    this.roundsInStage = 0;
    this.stars = 0;
    this.poseLostT = 0;
    this.wasPoseLost = false;
    this.messageT = 0;
    this.message = '';
    this.solvedT = 0;
    this.gameTime = 0;
    this.lastLogT = 0;
    this.rect = null;
    this.handPoints = [];   // [{side, x, y}] in canvas px
    this.lastLandmarks = null;
    this.particles = [];

    // Debug hooks (used by automated tests)
    this.debugStage = null;

    this.running = false;
    this.lastT = 0;
    this.loop = this.loop.bind(this);
    this.boundKey = (e) => this.onKey(e);

    this.numbers = [];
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
    this.W = w;
    this.H = h;
    this.S = h / 720;
    // Recompute the camera rect BEFORE generating the new round: newRound
    // places digits inside this.rect, and a nulled rect made it fall back
    // to the whole canvas - digits in the letterbox bars, outside hand
    // reach (unsolvable rounds after a resize or fullscreen toggle).
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    this.rect = vw && vh ? computeContainRect(vw, vh, w, h) : null;
    if (this.state === 'playing') this.newRound();
  }

  onKey(e) {
    if ((e.key === 'r' || e.key === 'R') && this.state === 'playing') {
      this.newRound();
      log('skip', { stage: this.stage });
    }
  }

  loop(t) {
    if (!this.running) return;
    const dt = Math.min((t - this.lastT) / 1000, 0.05);
    this.lastT = t;
    this.update(dt);
    this.render(dt);
    requestAnimationFrame(this.loop);
  }

  theme() {
    return THEMES[(this.stage - 1) % THEMES.length];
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
    this.gameTime += dt;

    // Hand positions in canvas px: the whole hand counts as pointing, so
    // we keep the wrist and the fingertip (farthest finger, extended a
    // little) and measure the digit's distance to that segment. A single
    // point near the wrist would land short of the digit when the kid
    // points with an extended arm - especially with hands that look big
    // on screen (kid close to the camera) and small targets (later
    // stages), which made rounds unsolvable.
    this.handPoints = [];
    if (landmarks && this.rect) {
      for (const h of getHands(landmarks)) {
        const w = landmarkToCanvas(h.wrist, this.rect);
        let tx = w.x;
        let ty = w.y;
        if (h.fingers.length) {
          const pts = h.fingers.map((p) => landmarkToCanvas(p, this.rect));
          let far = pts[0];
          let farD = -1;
          for (const p of pts) {
            const d = Math.hypot(p.x - w.x, p.y - w.y);
            if (d > farD) {
              farD = d;
              far = p;
            }
          }
          tx = w.x + (far.x - w.x) * 1.15;
          ty = w.y + (far.y - w.y) * 1.15;
        }
        this.handPoints.push({ side: h.side, wx: w.x, wy: w.y, tx, ty });
      }
    }
    const poseVisible = this.handPoints.length > 0;

    if (this.state === 'wait-pose' && poseVisible) {
      this.state = 'playing';
      this.messageT = 3.5;
      this.message = 'Point at the 6 and the 7 with both hands!';
      this.newRound();
      log('state', { from: 'wait-pose', to: 'playing' });
      audio.success();
    }

    if (this.state === 'playing') {
      this.updatePlaying(dt, poseVisible);
    }

    if (this.messageT > 0) this.messageT -= dt;
    if (this.solvedT > 0) {
      this.solvedT -= dt;
      if (this.solvedT <= 0) this.advanceRound();
    }

    // Particles
    for (const p of this.particles) {
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 400 * this.S * dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);

    // Telemetry (10 Hz)
    if (this.gameTime - this.lastLogT >= TELEMETRY_INTERVAL) {
      this.lastLogT = this.gameTime;
      const six = this.numbers.find((n) => n.digit === '6');
      const seven = this.numbers.find((n) => n.digit === '7');
      log('telemetry', {
        state: this.state,
        stage: this.stage,
        stars: this.stars,
        hands: this.handPoints.length,
        hover6: six ? +six.hoverT.toFixed(2) : null,
        hover7: seven ? +seven.hoverT.toFixed(2) : null,
        lost: +this.poseLostT.toFixed(2),
        derr: this.tracker ? this.tracker.errorCount : null,
      });
    }
  }

  updatePlaying(dt, poseVisible) {
    if (!poseVisible) {
      this.poseLostT += dt;
      for (const n of this.numbers) {
        n.hoverT = Math.max(0, n.hoverT - dt * 2);
        n.hoverHand = null;
      }
      if (!this.wasPoseLost && this.poseLostT > POSE_LOST_GRACE) {
        this.wasPoseLost = true;
        log('pose-lost', {});
      }
      return;
    }
    this.poseLostT = 0;
    this.wasPoseLost = false;
    if (this.solvedT > 0) return; // round already solved; waiting for the next

    const handR = HAND_SLACK * this.S;
    // Which hands hover each target: distance from the digit to the hand
    // segment (wrist -> fingertip), so any part of the hand counts.
    for (const n of this.numbers) {
      if (!n.target) continue;
      const sides = new Set();
      for (const h of this.handPoints) {
        const d = distToSegment(n.x, n.y, h.wx, h.wy, h.tx, h.ty);
        if (d < n.size * 0.5 + handR) sides.add(h.side);
      }
      n.hoverSides = sides;
      n.hoverHand = sides.size ? [...sides][0] : null;
    }
    const six = this.numbers.find((n) => n.digit === '6');
    const seven = this.numbers.find((n) => n.digit === '7');
    // Both targets pointed at the same time by DIFFERENT hands (either
    // assignment counts). Set-based, so one hand being closest to both
    // targets cannot block the solve.
    const s6 = six && six.hoverSides ? six.hoverSides : new Set();
    const s7 = seven && seven.hoverSides ? seven.hoverSides : new Set();
    const both = six && seven &&
      ((s6.has('left') && s7.has('right')) || (s6.has('right') && s7.has('left')));
    if (both) {
      six.hoverT += dt;
      seven.hoverT += dt;
      if (Math.min(six.hoverT, seven.hoverT) >= DWELL_TIME) {
        this.solveRound(six, seven);
      }
    } else {
      for (const n of [six, seven]) {
        if (n) n.hoverT = Math.max(0, n.hoverT - dt * 2);
      }
    }
  }

  solveRound(six, seven) {
    this.stars++;
    this.solvedT = SOLVED_PAUSE;
    this.messageT = SOLVED_PAUSE;
    this.message = 'Well done!';
    audio.success();
    for (const n of [six, seven]) {
      for (let i = 0; i < 14; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = (120 + Math.random() * 220) * this.S;
        this.particles.push({
          x: n.x, y: n.y,
          vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 100 * this.S,
          r: (3 + Math.random() * 5) * this.S,
          life: 0.9, maxLife: 0.9,
        });
      }
    }
    log('solve', { stage: this.stage, stars: this.stars, digit6: [Math.round(six.x), Math.round(six.y)], digit7: [Math.round(seven.x), Math.round(seven.y)] });
  }

  advanceRound() {
    this.roundsInStage++;
    if (this.roundsInStage >= ROUNDS_PER_STAGE) {
      this.roundsInStage = 0;
      if (this.stage < MAX_STAGE) {
        this.stage++;
        this.messageT = 2.5;
        this.message = 'Stage ' + this.stage + ' - ' + this.theme().name + '!';
        audio.success();
        log('stage', { stage: this.stage, name: this.theme().name });
      }
    }
    this.newRound();
  }

  newRound() {
    // A skip (R) or resize cancels any pending solve pause, so the skipped
    // round cannot still credit stage progress when the pause would expire.
    this.solvedT = 0;
    if (this.debugStage) {
      this.stage = Math.max(1, Math.min(MAX_STAGE, this.debugStage));
      this.debugStage = null;
    }
    const theme = this.theme();
    const stage = this.stage;
    const S = this.S;
    const count = Math.min(24, 7 + 3 * (stage - 1));
    const baseSize = Math.max(40, 96 - 10 * (stage - 1)) * S;
    const targetScale = Math.max(0.5, 1 - 0.1 * (stage - 1));
    const blend = Math.min(0.85, 0.2 * (stage - 1));
    const bgMid = mixHex(theme.bgTop, theme.bgBottom, 0.5);
    const targetColor = mixHex(theme.contrast, bgMid, blend);

    const rect = this.rect || { x: 0, y: 0, w: this.W, h: this.H };
    const margin = 70 * S;
    const x0 = rect.x + margin;
    const x1 = rect.x + rect.w - margin;
    const y0 = rect.y + margin;
    const y1 = rect.y + rect.h - margin;

    // Digit list: one 6, one 7, the rest random other digits.
    const digits = ['6', '7'];
    while (digits.length < count) {
      digits.push(OTHER_DIGITS[Math.floor(Math.random() * OTHER_DIGITS.length)]);
    }
    // Shuffle
    for (let i = digits.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [digits[i], digits[j]] = [digits[j], digits[i]];
    }

    // Positions: rejection sampling with minimum separation.
    const placed = [];
    const minDist = baseSize * 1.15;
    let guard = 0;
    while (placed.length < count && guard < 4000) {
      guard++;
      const x = x0 + Math.random() * Math.max(1, x1 - x0);
      const y = y0 + Math.random() * Math.max(1, y1 - y0);
      if (placed.some((p) => Math.hypot(p.x - x, p.y - y) < (minDist + p.size) * 0.5)) continue;
      placed.push({ x, y, size: baseSize });
    }

    this.numbers = placed.map((p, i) => {
      const digit = digits[i % digits.length];
      const target = digit === '6' || digit === '7';
      return {
        digit,
        x: p.x,
        y: p.y,
        size: target ? baseSize * targetScale : baseSize,
        color: target ? targetColor : theme.palette[i % theme.palette.length],
        target,
        hoverT: 0,
        hoverHand: null,
        hoverSides: new Set(),
      };
    });
    // Guarantee exactly one 6 and one 7 even if placement fell short:
    // fall back to deterministic positions rather than retrying forever.
    if (!this.numbers.some((n) => n.digit === '6') || !this.numbers.some((n) => n.digit === '7')) {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      this.numbers = [
        { digit: '6', x: cx - rect.w * 0.25, y: cy, size: baseSize * targetScale, color: targetColor, target: true, hoverT: 0, hoverHand: null, hoverSides: new Set() },
        { digit: '7', x: cx + rect.w * 0.25, y: cy, size: baseSize * targetScale, color: targetColor, target: true, hoverT: 0, hoverHand: null, hoverSides: new Set() },
      ];
    }
    log('round', { stage, count: this.numbers.length, baseSize: Math.round(baseSize), targetScale: +targetScale.toFixed(2), blend: +blend.toFixed(2) });
  }

  // ---------- rendering ----------

  render(dt) {
    const ctx = this.ctx;
    const theme = this.theme();

    // Background (no camera feed)
    const grad = ctx.createLinearGradient(0, 0, 0, this.H);
    grad.addColorStop(0, theme.bgTop);
    grad.addColorStop(1, theme.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.W, this.H);
    // Soft decorative dots
    ctx.fillStyle = 'rgba(255, 255, 255, 0.10)';
    for (let i = 0; i < 7; i++) {
      const x = ((i * 337 + this.stage * 91) % 100) / 100 * this.W;
      const y = ((i * 193 + this.stage * 57) % 100) / 100 * this.H;
      ctx.beginPath();
      ctx.arc(x, y, (60 + (i % 3) * 40) * this.S, 0, Math.PI * 2);
      ctx.fill();
    }

    if (this.state === 'playing' || this.state === 'wait-pose') {
      // Cartoon depiction of the character (from the pose landmarks)
      this.drawAvatarDepiction();
      // Digits in FRONT of the character, a bit transparent so the
      // character stays visible even where a digit covers it.
      ctx.save();
      ctx.globalAlpha = NUMBER_ALPHA;
      for (const n of this.numbers) this.drawNumber(n, theme);
      ctx.restore();
      // Hover feedback: dashed hint ring on a singly-pointed target,
      // filling progress ring once both are pointed at the same time.
      for (const n of this.numbers) {
        if (!n.target) continue;
        if (n.hoverT > 0) {
          ctx.strokeStyle = '#ffe66d';
          ctx.lineWidth = 7 * this.S;
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.size * 0.75, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, n.hoverT / DWELL_TIME));
          ctx.stroke();
        } else if (n.hoverHand) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.lineWidth = 3 * this.S;
          ctx.setLineDash([8 * this.S, 6 * this.S]);
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.size * 0.75, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
      // Particles
      for (const p of this.particles) {
        ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
        ctx.fillStyle = '#ffd54a';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    this.drawHud(theme);
    this.drawMessages();
  }

  drawNumber(n, theme) {
    // Digits are static within a round, so each one is composed once into
    // a small sprite canvas at full opacity and then blitted with
    // globalAlpha (set by the caller). Composing every frame would force
    // a canvas flush per digit per frame, and drawing strokeText+fillText
    // directly with globalAlpha would double-composite where the outline
    // and the fill overlap, leaving the outline almost opaque instead of
    // uniformly semi-transparent. Fresh number objects are created every
    // round, so the lazy sprite cache invalidates itself.
    if (!n.sprite) {
      const size = n.size;
      const box = Math.ceil(size * 1.6);
      const half = box / 2;
      const c = document.createElement('canvas');
      c.width = box;
      c.height = box;
      const sc = c.getContext('2d');
      sc.font = `bold ${size}px "Comic Sans MS", "Chalkboard SE", system-ui, sans-serif`;
      sc.textAlign = 'center';
      sc.textBaseline = 'middle';
      if (!n.target) {
        // Distractors get a dark outline so they stay easy to see;
        // the targets deliberately get none, so they blend in more.
        sc.lineWidth = Math.max(2, size / 9);
        sc.strokeStyle = theme.ink;
        sc.strokeText(n.digit, half, half);
      }
      sc.fillStyle = n.color;
      sc.fillText(n.digit, half, half);
      n.sprite = c;
      n.spriteHalf = half;
    }
    this.ctx.drawImage(n.sprite, Math.round(n.x - n.spriteHalf), Math.round(n.y - n.spriteHalf));
  }

  // Cartoon figure built from the pose landmarks: head, torso, arms with
  // big hands, legs. This is the only depiction of the player on screen.
  drawAvatarDepiction() {
    const lm = this.lastLandmarks;
    if (!lm || !this.rect) return;
    const ctx = this.ctx;
    const S = this.S;
    const vis = (i) => lm[i] && (lm[i].visibility === undefined || lm[i].visibility > 0.5);
    const pt = (i) => (vis(i) ? landmarkToCanvas(lm[i], this.rect) : null);
    const mid = (a, b) => {
      const pa = pt(a);
      const pb = pt(b);
      return pa && pb ? { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 } : pa || pb;
    };

    const shoulderMid = mid(11, 12);
    const hipMid = mid(23, 24);
    if (!shoulderMid || !hipMid) return;
    const pL = pt(11);
    const pR = pt(12);
    const shoulderDist = pL && pR ? Math.hypot(pL.x - pR.x, pL.y - pR.y) : 60 * S;
    const unit = Math.max(20 * S, shoulderDist);

    ctx.save();
    ctx.globalAlpha = 0.92;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Legs (blue overalls)
    ctx.strokeStyle = '#2a4bd7';
    ctx.lineWidth = unit * 0.22;
    for (const [hip, knee, ankle] of [[23, 25, 27], [24, 26, 28]]) {
      const h = pt(hip);
      const k = pt(knee);
      const a = pt(ankle);
      if (!h) continue;
      ctx.beginPath();
      ctx.moveTo(h.x, h.y);
      if (k) ctx.lineTo(k.x, k.y);
      if (a) ctx.lineTo(a.x, a.y);
      ctx.stroke();
      if (a) {
        ctx.fillStyle = '#6b3f1d';
        ctx.beginPath();
        ctx.ellipse(a.x, a.y + unit * 0.05, unit * 0.13, unit * 0.07, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Torso (red shirt)
    ctx.strokeStyle = '#e52521';
    ctx.lineWidth = unit * 0.42;
    ctx.beginPath();
    ctx.moveTo(shoulderMid.x, shoulderMid.y);
    ctx.lineTo(hipMid.x, hipMid.y);
    ctx.stroke();

    // Arms (skin) with big yellow hands - the pointers
    ctx.strokeStyle = '#ffbf69';
    ctx.lineWidth = unit * 0.16;
    for (const [shoulder, elbow, wrist] of [[11, 13, 15], [12, 14, 16]]) {
      const s = pt(shoulder);
      const e = pt(elbow);
      const w = pt(wrist);
      if (!s || !w) continue;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      if (e) ctx.lineTo(e.x, e.y);
      ctx.lineTo(w.x, w.y);
      ctx.stroke();
      ctx.fillStyle = '#ffd54a';
      ctx.strokeStyle = '#b8860b';
      ctx.lineWidth = unit * 0.05;
      ctx.beginPath();
      ctx.arc(w.x, w.y, unit * 0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#ffbf69';
      ctx.lineWidth = unit * 0.16;
    }

    // Head
    const headR = unit * 0.42;
    const headX = shoulderMid.x;
    const headY = shoulderMid.y - headR * 0.95;
    ctx.fillStyle = '#ffbf69';
    ctx.strokeStyle = '#b8860b';
    ctx.lineWidth = unit * 0.05;
    ctx.beginPath();
    ctx.arc(headX, headY, headR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Red cap
    ctx.fillStyle = '#e52521';
    ctx.beginPath();
    ctx.arc(headX, headY - headR * 0.15, headR * 1.02, Math.PI, Math.PI * 2);
    ctx.fill();
    // Eyes (mirrored, looking at the screen)
    ctx.fillStyle = '#222';
    ctx.beginPath();
    ctx.arc(headX - headR * 0.35, headY + headR * 0.1, headR * 0.1, 0, Math.PI * 2);
    ctx.arc(headX + headR * 0.35, headY + headR * 0.1, headR * 0.1, 0, Math.PI * 2);
    ctx.fill();
    // Smile
    ctx.strokeStyle = '#222';
    ctx.lineWidth = unit * 0.045;
    ctx.beginPath();
    ctx.arc(headX, headY + headR * 0.25, headR * 0.45, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();

    ctx.restore();
  }

  drawStar(x, y, r, color) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const rr = i % 2 === 0 ? r : r * 0.45;
      const px = Math.cos(a) * rr;
      const py = Math.sin(a) * rr;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  drawHud(theme) {
    if (this.state !== 'playing') return;
    const S = this.S;
    this.drawStar(40 * S, 42 * S, 20 * S, '#ffd54a');
    this.drawText('x ' + this.stars, 70 * S, 42 * S, 34 * S, '#ffffff', 'left');
    this.drawText('Stage ' + this.stage + ' - ' + theme.name, this.W - 24 * S, 42 * S, 30 * S, '#ffffff', 'right');
  }

  drawPanel(cx, cy, w, h) {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(20, 20, 50, 0.75)';
    ctx.beginPath();
    ctx.roundRect(cx - w / 2, cy - h / 2, w, h, 24 * this.S);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 3 * this.S;
    ctx.stroke();
  }

  drawMessages() {
    const cx = this.W / 2;
    const cy = this.H / 2;
    const S = this.S;

    if (this.state === 'loading' || this.state === 'error') {
      this.drawPanel(cx, cy, 620 * S, 140 * S);
      this.drawText(this.statusText, cx, cy, 28 * S);
      return;
    }

    if (this.state === 'wait-pose') {
      this.drawPanel(cx, cy, 660 * S, 210 * S);
      this.drawText('Step in front of the camera!', cx, cy - 35 * S, 36 * S, '#ffe66d');
      this.drawText('I need to see your whole body.', cx, cy + 20 * S, 26 * S);
      return;
    }

    if (this.state === 'playing') {
      if (this.poseLostT > POSE_LOST_GRACE) {
        this.drawPanel(cx, cy - 170 * S, 620 * S, 120 * S);
        this.drawText('I cannot see you!', cx, cy - 195 * S, 34 * S, '#ff8fa3');
        this.drawText('Step back into view.', cx, cy - 148 * S, 26 * S);
      } else if (this.messageT > 0) {
        this.drawText(this.message, cx, cy - 210 * S, 38 * S, '#ffe66d');
      }
    }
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

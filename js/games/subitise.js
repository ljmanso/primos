// Subitise! How many? A flash-and-answer game controlled by the hands.
// Flow per round (modeled on the classic subitising trainer):
//   1. Get-ready cue in words ("Ready... Steady... Look!") - no digits,
//      so no numbers appear just before the child answers.
//   2. N objects flash on screen for a few seconds, in a random
//      arrangement (line, dice pips, ring, groups, ten-frame, scatter).
//   3. The objects vanish and a dedicated NUMBER SELECTION screen
//      appears: big digit buttons. The child points BOTH hands at the
//      answer and holds for a moment (a ring fills around the button)
//      to confirm - one hand alone never selects, so a resting hand
//      cannot answer unwillingly.
//   4. Feedback: correct -> fanfare, star, confetti; wrong -> gentle
//      sound and the objects reappear with count-along numbers.
// The camera feed is NOT drawn; hand cursors show where the hands are,
// but ONLY during the answer phase (while watching, no hands are shown).
// The skeleton (pose) is only REQUIRED for providing the answer:
// the cue, the flash and the feedback play out regardless of whether the
// pose is visible, and only the answer phase waits for hands.
// Hand detection here is deliberately strict (high visibility, in-frame
// wrist, fingertip on the button, two distinct wrists): MediaPipe reports
// phantom limbs with high visibility, and a ghost hand must never answer
// for the child.
// Stages get harder: more objects, shorter flash, trickier
// arrangements (scatter is hardest), smaller objects.
//
// Debug hooks for automated tests: window.__PRIMOS_FAKE_LM (fake pose),
// game.debugForceNumber (next round's answer), game.debugStage,
// game.debugSkipCue (jump straight to the answer phase).

import {
  getPoseLandmarker,
  PoseTracker,
  getHands,
} from '../pose.js';
import { computeContainRect, landmarkToCanvas } from '../camera.js';
import { log } from '../diag.js';
import * as audio from '../audio.js';

// ---------- tuning (adjust these for your kid) ----------
const CUE_TIME = 1.8;          // seconds of "Ready... Steady... Look!"
const WAIT_POSE_MAX = 2.5;     // seconds the start screen shows without a pose
const DWELL_TIME = 0.7;        // seconds pointing at a digit to confirm
const HAND_SLACK = 30;         // px at 720p of extra hover radius around a digit
const HAND_MIN_VISIBILITY = 0.75; // wrist visibility needed to count as a hand
const MIN_HAND_SEP = 50;       // px at 720p between the two wrists to count as two hands
const FEEDBACK_CORRECT = 1.6;  // seconds of celebration before the next round
const FEEDBACK_WRONG = 2.6;    // seconds the answer is revealed after a miss
const STARS_PER_STAGE = 4;     // correct answers before the stage advances
const POSE_LOST_GRACE = 1.0;
const TELEMETRY_INTERVAL = 0.1;

// Stage presets (like the age presets of the original trainer).
const STAGES = [
  { min: 1, max: 3,  showTime: 2.5, objSize: 46, arrangements: ['line', 'dice', 'ring'],
    shapes: ['circle'] },
  { min: 1, max: 5,  showTime: 2.0, objSize: 40, arrangements: ['line', 'dice', 'ring', 'groups'],
    shapes: ['circle', 'star'] },
  { min: 1, max: 5,  showTime: 1.5, objSize: 36, arrangements: ['dice', 'ring', 'groups', 'scatter'],
    shapes: ['circle', 'star', 'heart'] },
  { min: 1, max: 8,  showTime: 1.2, objSize: 32, arrangements: ['groups', 'scatter', 'frame'],
    shapes: ['circle', 'square', 'star', 'heart'] },
  { min: 1, max: 10, showTime: 1.0, objSize: 28, arrangements: ['scatter', 'frame', 'groups'],
    shapes: ['circle', 'square', 'triangle', 'star', 'heart'] },
];
const MAX_STAGE = STAGES.length;

const COLORS = ['#e52521', '#2a4bd7', '#0f8b3d', '#ff7b00', '#8338ec', '#e91e63'];

export class SubitiseGame {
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
    this.stars = 0;
    this.stageStars = 0;
    this.round = 0;
    this.phase = 'cue';       // cue | show | answer | feedback
    this.phaseT = 0;
    this.cueT = 0;
    this.showT = 0;
    this.feedbackKind = null; // 'correct' | 'wrong'
    this.message = '';
    this.messageT = 0;
    this.poseLostT = 0;
    this.wasPoseLost = false;
    this.waitT = 0;            // time spent on the start screen
    this.gameTime = 0;
    this.lastLogT = 0;
    this.rect = null;
    this.handPoints = [];     // [{side, wx, wy, tx, ty}] canvas px
    this.lastLandmarks = null;
    this.particles = [];

    // Current round
    this.target = 0;
    this.objects = [];        // [{x, y, shape, color, size}]
    this.arrangement = '';
    this.choices = [];        // [{digit, x, y, r, hoverT}]

    // Debug hooks (used by automated tests)
    this.debugForceNumber = null;
    this.debugStage = null;
    this.debugSkipCue = false;

    this.running = false;
    this.lastT = 0;
    this.loop = this.loop.bind(this);
    this.boundKey = (e) => this.onKey(e);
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
    this.rect = null;
    if (this.state === 'playing') this.startRound();
  }

  onKey(e) {
    if ((e.key === 'r' || e.key === 'R') && this.state === 'playing') {
      this.startRound();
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

  stageDef() {
    return STAGES[Math.min(this.stage, MAX_STAGE) - 1];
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

    // Hand positions: wrist + extended fingertip (the fingertip is what
    // counts as pointing; the segment is kept for drawing the arm).
    // Only CONFIDENT hands are kept: MediaPipe often reports high
    // visibility for limbs that are out of frame or occluded, and such a
    // ghost hand must never answer for the child, so we require a high
    // visibility and a wrist inside the camera frame.
    this.handPoints = [];
    if (landmarks && this.rect) {
      for (const h of getHands(landmarks, HAND_MIN_VISIBILITY)) {
        if (h.wrist.x < 0.01 || h.wrist.x > 0.99 || h.wrist.y < 0.01 || h.wrist.y > 0.99) continue;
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
        this.handPoints.push({ side: h.side, wx: w.x, wy: w.y, tx, ty, vis: h.wrist.visibility });
      }
    }
    const poseVisible = this.handPoints.length > 0;
    // Lenient check (any wrist the model reports, even out of frame) is
    // only used to leave the start screen quickly; answering always uses
    // the strict hands above.
    const anyHandVisible = landmarks ? getHands(landmarks).length > 0 : false;

    if (this.state === 'wait-pose') {
      this.waitT += dt;
      // The skeleton is only required for ANSWERING, not for watching:
      // start as soon as hands are visible, or after a short get-ready
      // wait so the game never blocks on pose detection.
      if (anyHandVisible || this.waitT >= WAIT_POSE_MAX) {
        this.state = 'playing';
        this.startRound();
        log('state', { from: 'wait-pose', to: 'playing', waitedPose: anyHandVisible });
        audio.success();
      }
    }

    if (this.state === 'playing') {
      this.updatePlaying(dt, poseVisible);
    }

    if (this.messageT > 0) this.messageT -= dt;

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
      log('telemetry', {
        state: this.state,
        phase: this.phase,
        stage: this.stage,
        stars: this.stars,
        target: this.target,
        hands: this.handPoints.length,
        handInfo: this.handPoints.map((h) => ({
          s: h.side, x: Math.round(h.wx), y: Math.round(h.wy),
          v: h.vis == null ? null : +h.vis.toFixed(2),
        })),
        lost: +this.poseLostT.toFixed(2),
        derr: this.tracker ? this.tracker.errorCount : null,
      });
    }
  }

  updatePlaying(dt, poseVisible) {
    if (this.phase === 'answer') {
      // The skeleton is required ONLY here: answering needs hands.
      if (!poseVisible) {
        this.poseLostT += dt;
        if (!this.wasPoseLost && this.poseLostT > POSE_LOST_GRACE) {
          this.wasPoseLost = true;
          log('pose-lost', { phase: this.phase });
        }
        return; // the answer waits for hands
      }
      this.poseLostT = 0;
      this.wasPoseLost = false;
      this.updateAnswer(dt);
      return;
    }

    // Watching (cue, show, feedback) never depends on the pose: the
    // timers run even if the child is out of view.
    this.poseLostT = 0;
    this.wasPoseLost = false;
    if (this.phase === 'cue') {
      this.cueT += dt;
      if (this.cueT >= CUE_TIME || this.debugSkipCue) {
        this.debugSkipCue = false;
        this.startShow();
      }
    } else if (this.phase === 'show') {
      this.showT -= dt;
      if (this.showT <= 0) {
        this.startAnswer();
      }
    } else if (this.phase === 'feedback') {
      this.phaseT -= dt;
      if (this.phaseT <= 0) {
        this.startRound();
      }
    }
  }

  startRound() {
    if (this.debugStage) {
      this.stage = Math.max(1, Math.min(MAX_STAGE, this.debugStage));
      this.debugStage = null;
    }
    const def = this.stageDef();
    this.round++;
    this.target = this.debugForceNumber != null
      ? this.debugForceNumber
      : def.min + Math.floor(Math.random() * (def.max - def.min + 1));
    this.debugForceNumber = null;
    this.arrangement = def.arrangements[Math.floor(Math.random() * def.arrangements.length)];
    this.objects = this.makeObjects(this.target, def, this.arrangement);
    this.choices = [];
    this.phase = 'cue';
    this.cueT = 0;
    this.feedbackKind = null;
    this.message = '';
    this.messageT = 0;
    log('round', { round: this.round, stage: this.stage, target: this.target, arrangement: this.arrangement, showTime: def.showTime });
  }

  startShow() {
    this.phase = 'show';
    this.showT = this.stageDef().showTime;
    log('show', { target: this.target, showTime: +this.showT.toFixed(2) });
  }

  startAnswer() {
    this.phase = 'answer';
    audio.coin(); // chime when the objects disappear
    const def = this.stageDef();
    const digits = [];
    for (let d = def.min; d <= def.max; d++) digits.push(d);
    // Number selection screen: big buttons, one row up to 5 digits,
    // two rows above that.
    const S = this.S;
    const btn = Math.min(150 * S, (this.W * 0.8) / Math.max(digits.length, 1));
    const rows = digits.length > 5 ? 2 : 1;
    const perRow = Math.ceil(digits.length / rows);
    const cy = this.H * 0.62;
    this.choices = digits.map((d, i) => {
      const row = Math.floor(i / perRow);
      const col = i % perRow;
      const rowCount = Math.min(perRow, digits.length - row * perRow);
      const x = this.W / 2 + (col - (rowCount - 1) / 2) * btn * 1.15;
      const y = cy + (row - (rows - 1) / 2) * btn * 1.25;
      return { digit: d, x, y, r: btn * 0.52, size: btn * 0.62, hoverT: 0, hoverSides: new Set(), bothHands: false };
    });
    log('answer', { choices: digits });
  }

  updateAnswer(dt) {
    const handR = HAND_SLACK * this.S;
    const minSep = MIN_HAND_SEP * this.S;
    // Each hand points at AT MOST ONE button: its nearest within reach.
    // Adjacent buttons' hover zones overlap, so assigning hands per button
    // let two buttons dwell simultaneously and the lower digit always won
    // regardless of which one the child favored.
    const byChoice = new Map(this.choices.map((c) => [c, {}]));
    for (const h of this.handPoints) {
      let best = null;
      let bestD = Infinity;
      for (const c of this.choices) {
        // Only the FINGERTIP counts, so a resting arm that happens to hang
        // near a button does not hover it.
        const d = Math.hypot(c.x - h.tx, c.y - h.ty);
        if (d < c.r + handR && d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (best) byChoice.get(best)[h.side] = h;
    }
    for (const c of this.choices) {
      const bySide = byChoice.get(c);
      const sides = new Set(Object.keys(bySide));
      c.hoverSides = sides;
      // BOTH hands must point at the same digit at the same time, so a
      // single resting hand can never select a number unwillingly...
      let both = sides.has('left') && sides.has('right');
      if (both) {
        // ...and they must be two DISTINCT hands: the model sometimes
        // collapses both wrists onto one raised hand, which is still
        // just one hand.
        const wl = bySide.left;
        const wr = bySide.right;
        if (Math.hypot(wl.wx - wr.wx, wl.wy - wr.wy) < minSep) both = false;
      }
      c.bothHands = both;
      if (both) {
        c.hoverT += dt;
        if (c.hoverT >= DWELL_TIME) {
          this.answer(c.digit);
          return;
        }
      } else {
        c.hoverT = Math.max(0, c.hoverT - dt * 2);
      }
    }
  }

  answer(digit) {
    const correct = digit === this.target;
    this.phase = 'feedback';
    this.feedbackKind = correct ? 'correct' : 'wrong';
    if (correct) {
      this.stars++;
      this.stageStars++;
      this.phaseT = FEEDBACK_CORRECT;
      this.message = 'Yes! ' + this.target + '!';
      this.messageT = FEEDBACK_CORRECT;
      audio.success();
      this.burst(this.W / 2, this.H * 0.45, 40);
      if (this.stageStars >= STARS_PER_STAGE && this.stage < MAX_STAGE) {
        this.stage++;
        this.stageStars = 0;
        this.message = 'Stage ' + this.stage + '!';
        this.messageT = FEEDBACK_CORRECT + 0.8;
        this.phaseT = FEEDBACK_CORRECT + 0.8;
        log('stage', { stage: this.stage });
      }
      log('correct', { stage: this.stage, target: this.target, stars: this.stars });
    } else {
      this.phaseT = FEEDBACK_WRONG;
      this.message = 'It was ' + this.target + '!';
      this.messageT = FEEDBACK_WRONG;
      audio.oops();
      log('wrong', { stage: this.stage, target: this.target, answered: digit });
    }
  }

  burst(x, y, n) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (150 + Math.random() * 300) * this.S;
      this.particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 150 * this.S,
        r: (3 + Math.random() * 6) * this.S,
        life: 1.1, maxLife: 1.1,
        color: COLORS[Math.floor(Math.random() * COLORS.length)],
      });
    }
  }

  // ---------- round generation ----------

  makeObjects(n, def, arrangement) {
    const S = this.S;
    const size = def.objSize * S;
    const shape = def.shapes[Math.floor(Math.random() * def.shapes.length)];
    const color = COLORS[Math.floor(Math.random() * COLORS.length)];
    const cx = this.W / 2;
    const cy = this.H * 0.40;
    let offsets;
    if (arrangement === 'line') {
      const sp = size * 1.7;
      offsets = Array.from({ length: n }, (_, i) => ({ x: (i - (n - 1) / 2) * sp, y: 0 }));
    } else if (arrangement === 'dice' && n <= 6) {
      const g = size * 1.5;
      const pips = {
        1: [[0, 0]],
        2: [[-1, -1], [1, 1]],
        3: [[-1, -1], [0, 0], [1, 1]],
        4: [[-1, -1], [1, -1], [-1, 1], [1, 1]],
        5: [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]],
        6: [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]],
      };
      offsets = pips[n].map(([gx, gy]) => ({ x: gx * g, y: gy * g }));
    } else if (arrangement === 'ring') {
      const r = Math.max(size * 2.2, size * 0.85 * n);
      offsets = Array.from({ length: n }, (_, i) => {
        const a = (i / n) * Math.PI * 2 - Math.PI / 2;
        return { x: Math.cos(a) * r * 1.25, y: Math.sin(a) * r * 0.8 };
      });
    } else if (arrangement === 'groups') {
      // Split into two groups (seeing 5 as 3 and 2).
      const a = Math.ceil(n / 2);
      const b = n - a;
      const sp = size * 1.5;
      const gap = size * 2.6;
      const offs = [];
      for (let i = 0; i < a; i++) offs.push({ x: -gap / 2 + (i - (a - 1) / 2) * sp, y: 0 });
      for (let i = 0; i < b; i++) offs.push({ x: gap / 2 + (i - (b - 1) / 2) * sp, y: 0 });
      offsets = offs;
    } else if (arrangement === 'frame') {
      // Five/ten frame: fill cells row by row.
      const cell = size * 1.6;
      const cols = 5;
      const rows = Math.ceil(n / cols);
      offsets = [];
      for (let i = 0; i < n; i++) {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const rowCount = Math.min(cols, n - row * cols);
        offsets.push({
          x: (col - (rowCount - 1) / 2) * cell,
          y: (row - (rows - 1) / 2) * cell,
        });
      }
    } else {
      // scatter: random positions with minimum separation (hardest)
      offsets = [];
      let guard = 0;
      while (offsets.length < n && guard++ < 2000) {
        const x = (Math.random() - 0.5) * size * 7;
        const y = (Math.random() - 0.5) * size * 4.5;
        if (offsets.some((o) => Math.hypot(o.x - x, o.y - y) < size * 1.5)) continue;
        offsets.push({ x, y });
      }
    }
    return offsets.map((o) => ({
      x: cx + o.x,
      y: cy + o.y,
      shape,
      color,
      size,
    }));
  }

  // ---------- rendering ----------

  render(dt) {
    const ctx = this.ctx;
    const S = this.S;

    // Background (no camera feed)
    const grad = ctx.createLinearGradient(0, 0, 0, this.H);
    grad.addColorStop(0, '#fdf6e3');
    grad.addColorStop(1, '#f0e2b6');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.W, this.H);
    ctx.fillStyle = 'rgba(120, 90, 40, 0.06)';
    for (let i = 0; i < 7; i++) {
      const x = ((i * 337 + this.stage * 91) % 100) / 100 * this.W;
      const y = ((i * 193 + this.stage * 57) % 100) / 100 * this.H;
      ctx.beginPath();
      ctx.arc(x, y, (60 + (i % 3) * 40) * S, 0, Math.PI * 2);
      ctx.fill();
    }

    if (this.state === 'playing') {
      if (this.phase === 'cue') this.drawCue();
      if (this.phase === 'show') this.drawShow();
      if (this.phase === 'answer') this.drawAnswer();
      if (this.phase === 'feedback') this.drawFeedback();
      // Hands are only visible when the choice needs to be made.
      if (this.phase === 'answer') this.drawHands();
      for (const p of this.particles) {
        ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
        ctx.fillStyle = p.color || '#ffd54a';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    this.drawHud();
    this.drawMessages();
  }

  drawCue() {
    const ctx = this.ctx;
    const S = this.S;
    const t = this.cueT;
    const word = t < CUE_TIME / 3 ? 'Ready...' : t < (2 * CUE_TIME) / 3 ? 'Steady...' : 'Look!';
    const scale = word === 'Look!' ? 1.15 : 1;
    this.drawText(word, this.W / 2, this.H * 0.42, 64 * S * scale, '#5b4a1f');
    this.drawText('Get ready to see some shapes!', this.W / 2, this.H * 0.42 + 70 * S, 30 * S, '#8a7a4f');
  }

  drawShow() {
    const ctx = this.ctx;
    const S = this.S;
    const def = this.stageDef();
    for (const o of this.objects) this.drawShape(o);
    // Shrinking time bar
    const frac = Math.max(0, this.showT / def.showTime);
    const bw = this.W * 0.5;
    const bx = (this.W - bw) / 2;
    const by = this.H * 0.72;
    ctx.fillStyle = 'rgba(90, 70, 30, 0.15)';
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, 14 * S, 7 * S);
    ctx.fill();
    ctx.fillStyle = frac > 0.35 ? '#7bc950' : '#f3722c';
    ctx.beginPath();
    ctx.roundRect(bx, by, bw * frac, 14 * S, 7 * S);
    ctx.fill();
  }

  drawAnswer() {
    const ctx = this.ctx;
    const S = this.S;
    // Dim backdrop + panel: the dedicated number selection screen.
    ctx.fillStyle = 'rgba(40, 30, 10, 0.25)';
    ctx.fillRect(0, 0, this.W, this.H);
    this.drawText('How many? Point with BOTH hands!', this.W / 2, this.H * 0.30, 44 * S, '#5b4a1f');
    for (const c of this.choices) {
      const sides = c.hoverSides || new Set();
      const both = c.bothHands === true;
      const hovered = c.hoverT > 0;
      // Button
      ctx.fillStyle = both ? '#ffe9a8' : '#fffdf5';
      ctx.strokeStyle = both ? '#f3a712' : '#c9b458';
      ctx.lineWidth = (both ? 6 : 4) * S;
      ctx.beginPath();
      ctx.roundRect(c.x - c.r, c.y - c.r, c.r * 2, c.r * 2, 18 * S);
      ctx.fill();
      ctx.stroke();
      // Digit
      ctx.font = `bold ${c.size}px "Comic Sans MS", "Chalkboard SE", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#5b4a1f';
      ctx.fillText(String(c.digit), c.x, c.y + c.size * 0.04);
      // Dwell ring (fills only while BOTH hands point here)
      if (c.hoverT > 0) {
        ctx.strokeStyle = '#f3a712';
        ctx.lineWidth = 8 * S;
        ctx.beginPath();
        ctx.arc(c.x, c.y, c.r + 10 * S, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, c.hoverT / DWELL_TIME));
        ctx.stroke();
      } else if (sides.size > 0) {
        // Not both hands (one hand, or two hands collapsed onto the same
        // spot): dashed hint ring - the child learns to add the other hand.
        ctx.strokeStyle = 'rgba(91, 74, 31, 0.5)';
        ctx.lineWidth = 3 * S;
        ctx.setLineDash([8 * S, 6 * S]);
        ctx.beginPath();
        ctx.arc(c.x, c.y, c.r + 10 * S, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }

  drawFeedback() {
    const ctx = this.ctx;
    const S = this.S;
    if (this.feedbackKind === 'wrong') {
      // Reveal the objects again, with count-along numbers.
      ctx.fillStyle = 'rgba(40, 30, 10, 0.15)';
      ctx.fillRect(0, 0, this.W, this.H);
      this.objects.forEach((o, i) => {
        this.drawShape(o);
        ctx.font = `bold ${o.size * 0.5}px "Comic Sans MS", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#5b4a1f';
        ctx.fillText(String(i + 1), o.x + o.size * 0.75, o.y - o.size * 0.75);
      });
    }
    this.drawText(this.message, this.W / 2, this.H * 0.72, 52 * S,
      this.feedbackKind === 'correct' ? '#0f8b3d' : '#b3401f');
  }

  drawShape(o) {
    const ctx = this.ctx;
    const r = o.size / 2;
    ctx.fillStyle = o.color;
    ctx.strokeStyle = 'rgba(60, 40, 10, 0.55)';
    ctx.lineWidth = Math.max(2, o.size * 0.06);
    ctx.beginPath();
    if (o.shape === 'square') {
      ctx.roundRect(o.x - r, o.y - r, o.size, o.size, o.size * 0.15);
    } else if (o.shape === 'triangle') {
      ctx.moveTo(o.x, o.y - r);
      ctx.lineTo(o.x + r, o.y + r * 0.8);
      ctx.lineTo(o.x - r, o.y + r * 0.8);
      ctx.closePath();
    } else if (o.shape === 'star') {
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const rr = i % 2 === 0 ? r : r * 0.45;
        const px = o.x + Math.cos(a) * rr;
        const py = o.y + Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    } else if (o.shape === 'heart') {
      ctx.moveTo(o.x, o.y + r * 0.8);
      ctx.bezierCurveTo(o.x - r * 1.5, o.y - r * 0.3, o.x - r * 0.6, o.y - r * 1.3, o.x, o.y - r * 0.35);
      ctx.bezierCurveTo(o.x + r * 0.6, o.y - r * 1.3, o.x + r * 1.5, o.y - r * 0.3, o.x, o.y + r * 0.8);
      ctx.closePath();
    } else {
      ctx.arc(o.x, o.y, r, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.stroke();
  }

  drawHands() {
    const ctx = this.ctx;
    const S = this.S;
    for (const h of this.handPoints) {
      // Arm line wrist -> fingertip
      ctx.strokeStyle = 'rgba(255, 191, 105, 0.9)';
      ctx.lineWidth = 12 * S;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(h.wx, h.wy);
      ctx.lineTo(h.tx, h.ty);
      ctx.stroke();
      // Fingertip cursor: yellow only when both hands share a button
      const hovering = this.choices.some((c) => c.bothHands &&
        Math.hypot(c.x - h.tx, c.y - h.ty) < c.r + HAND_SLACK * S);
      ctx.fillStyle = hovering ? '#ffd54a' : '#ffffff';
      ctx.strokeStyle = '#5b4a1f';
      ctx.lineWidth = 3 * S;
      ctx.beginPath();
      ctx.arc(h.tx, h.ty, 16 * S, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffbf69';
      ctx.beginPath();
      ctx.arc(h.tx, h.ty, 8 * S, 0, Math.PI * 2);
      ctx.fill();
    }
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

  drawHud() {
    if (this.state !== 'playing') return;
    const S = this.S;
    this.drawStar(40 * S, 42 * S, 20 * S, '#ffd54a');
    this.drawText('x ' + this.stars, 70 * S, 42 * S, 34 * S, '#5b4a1f', 'left');
    this.drawText('Stage ' + this.stage, this.W - 24 * S, 42 * S, 30 * S, '#5b4a1f', 'right');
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
      this.drawText('Get your hands ready to answer!', cx, cy + 20 * S, 26 * S);
      return;
    }

    if (this.state === 'playing' && this.poseLostT > POSE_LOST_GRACE) {
      this.drawPanel(cx, cy - 170 * S, 620 * S, 120 * S);
      this.drawText('I cannot see your hands!', cx, cy - 195 * S, 34 * S, '#ff8fa3');
      this.drawText('Show me your hands to answer.', cx, cy - 148 * S, 26 * S);
    }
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

  drawText(text, x, y, size, color, align = 'center') {
    const ctx = this.ctx;
    ctx.font = `bold ${size}px "Comic Sans MS", "Chalkboard SE", system-ui, sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(2, size / 8);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
}

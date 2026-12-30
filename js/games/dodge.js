// Dodge! A pseudo-3D three-lane runner controlled by the body.
// The character runs toward the horizon; the kid moves side to side
// (hip position vs a dynamically calibrated center) to change lanes and
// jumps (discrete, velocity-gated hip rise) to clear low obstacles.
// High obstacles must be dodged by changing lanes - jumping into them
// costs a heart. The camera feed is NOT drawn: only the 3D scenario.
// Stages cycle through themed scenarios (dehesa, snow, volcano, park).
//
// Jumping is a DISCRETE ACTION, same recognition as Jump Jump: a fast
// upward hip movement against the dynamic baseline triggers one fixed
// ballistic arc; the character always lands. The lane center adapts at two
// rates: quickly near the middle (small posture shifts never trigger a
// lane) and slowly while leaning (a held lean keeps the side lane for many
// seconds, and walking to a new spot self-corrects within a few seconds).
//
// Debug hooks for automated tests: window.__PRIMOS_FAKE_LM (fake pose),
// game.debugNextObstacle ({type:'low'|'high', lane:-1|0|1}),
// game.debugNoSpawn (true disables random spawns).

import {
  getPoseLandmarker,
  PoseTracker,
  getBodyMetrics,
} from '../pose.js';
import { log } from '../diag.js';
import * as audio from '../audio.js';

// ---------- tuning (adjust these for your kid) ----------
const BASELINE_WINDOW = 2.0;    // seconds of hip history for the dynamic baselines
const JUMP_TORSO_FRACTION = 0.3; // a "jump" = hips rise this fraction of torso length
const MIN_JUMP_RISE = 0.035;
const MAX_JUMP_RISE = 0.1;
const MAX_JUMP_DURATION = 1.5;  // seconds; longer "jumps" mean a stale baseline -> force land
const JUMP_MIN_VELOCITY = 0.25; // normalized hip-rise per second; action gate
const GRAVITY = 2200;           // px/s^2 at 720p; hop arc
const JUMP_IMPULSE = 740;       // px/s at 720p; ~0.67s airtime, ~1.5 world units apex
const START_HEARTS = 3;
const INVULN_TIME = 1.5;        // seconds of mercy after a hit
const POSE_LOST_GRACE = 1.0;    // seconds before showing the "I can't see you" warning
const TELEMETRY_INTERVAL = 0.1;

// Pseudo-3D world (world units; the camera sits at z=0, height CAM_H)
const Z_PLAYER = 8;             // the character runs at this depth
const Z_FAR = 75;               // obstacles spawn here
const Z_NEAR = 3;               // despawn behind the player
const CAM_H = 3.2;              // camera height above the ground
const LANE_W = 2.2;             // world units between lane centers
const PLAYER_H = 1.7;           // character height in world units
const FOCAL = 0.9;              // focal length as a fraction of canvas height
const HORIZON = 0.3;            // horizon line as a fraction of canvas height
const WORLD_SPEED_START = 14;   // world units per second
const WORLD_SPEED_MAX = 26;
const SPAWN_GAP_START = 17;     // world units between obstacles
const SPAWN_GAP_MIN = 9;
const FIRST_SPAWN_DIST = 24;    // clear running before the first obstacle
const STAGE_SCORE = 15;         // points (obstacles passed) per stage
const LANE_DEADZONE = 0.035;    // normalized hip-x lean that leaves the center lane
const LANE_RELEASE = 0.015;     // lean below this returns to the center lane
const X_CENTER_TAU_FAST = 1.5;  // seconds; center adaptation in the middle lane
const X_CENTER_TAU_SLOW = 5.0;  // seconds; center adaptation while a lane is held
const LOW_H = 0.7;              // low obstacle height (world units)
const LOW_CLEAR = 0.15;         // extra clearance needed over a low obstacle
const HIGH_BOTTOM = 2.3;        // underside of high obstacles (world units)

// Stage themes: sky, ground, decor and obstacle colors.
const THEMES = [
  {
    name: 'Dehesa',
    skyTop: '#7ec8e3', skyHorizon: '#f6e8b1',
    ground: '#b5a642', groundDark: '#8f7f2f', stripe: 'rgba(90, 75, 20, 0.25)',
    laneLine: 'rgba(255, 255, 255, 0.4)',
    trunk: '#6b4a2b', canopy: '#3f6b3a', canopyDark: '#2c4f28',
    low: '#8d6e63', lowTop: '#a1887f', high: '#5d4037', highTop: '#795548',
    decor: 'oak',
  },
  {
    name: 'Snow',
    skyTop: '#9db8d9', skyHorizon: '#e8f0fa',
    ground: '#e3edf7', groundDark: '#b9cde4', stripe: 'rgba(120, 140, 170, 0.3)',
    laneLine: 'rgba(70, 100, 140, 0.5)',
    trunk: '#5d4037', canopy: '#2e6b4f', canopyDark: '#1f4d38',
    low: '#90a4ae', lowTop: '#b0bec5', high: '#6d4c41', highTop: '#8d6e63',
    decor: 'pine',
  },
  {
    name: 'Volcano',
    skyTop: '#2b1420', skyHorizon: '#b3401f',
    ground: '#3a3336', groundDark: '#241f22', stripe: 'rgba(255, 90, 30, 0.18)',
    laneLine: 'rgba(255, 160, 90, 0.4)',
    trunk: '#241f22', canopy: '#4a3b3f', canopyDark: '#2e2529',
    low: '#4e342e', lowTop: '#6d4c41', high: '#33272a', highTop: '#4e342e',
    decor: 'rock',
  },
  {
    name: 'Park',
    skyTop: '#87ceeb', skyHorizon: '#dff3fd',
    ground: '#7bc950', groundDark: '#5da33c', stripe: 'rgba(40, 90, 20, 0.22)',
    laneLine: 'rgba(255, 255, 255, 0.45)',
    trunk: '#795548', canopy: '#43a047', canopyDark: '#2e7d32',
    low: '#8d6e63', lowTop: '#a1887f', high: '#5d4037', highTop: '#795548',
    decor: 'tree',
  },
];

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export class DodgeGame {
  constructor({ video, canvas, onExit }) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onExit = onExit;
    this.W = canvas.width;
    this.H = canvas.height;
    this.S = this.H / 720;

    this.state = 'loading'; // loading | wait-pose | playing | gameover | error
    this.statusText = 'Loading pose model...';
    this.tracker = null;

    // Calibration / action recognition state
    this.baseline = 0;       // hip-y baseline (jump detection)
    this.xCenter = 0;        // hip-x center (lane detection)
    this.jumpRise = 0.06;
    this.kidJumping = false;
    this.jumpStartT = 0;
    this.hipHistory = [];    // {t, hipY, torso} while grounded
    this.wasPoseLost = false;
    this.lastLogT = 0;
    this.prevRise = null;
    this.prevRiseT = 0;
    this.riseVel = 0;

    // Game state
    this.hearts = START_HEARTS;
    this.poseLostT = 0;
    this.shake = 0;
    this.messageT = 0;
    this.message = '';
    this.gameTime = 0;

    // Debug hooks (used by automated tests)
    this.debugNextObstacle = null;
    this.debugNoSpawn = false;

    this.running = false;
    this.lastT = 0;
    this.loop = this.loop.bind(this);
    this.boundKey = (e) => this.onKey(e);

    this.resetWorld();
  }

  resetWorld() {
    this.obstacles = [];     // {z, lane, type, resolved, hit}
    this.decor = [];         // {z, side, kind, size, tint}
    this.score = 0;
    this.hearts = START_HEARTS;
    this.invulnT = 0;
    this.worldZ = 0;         // odometer for ground stripes
    this.speed = WORLD_SPEED_START;
    this.spawnCountdown = FIRST_SPAWN_DIST;
    this.decorCountdown = 4;
    this.stageIndex = 0;
    this.laneTarget = 0;
    this.runPhase = 0;
    this.avatar = { wx: 0, jumpPx: 0, vy: 0, onGround: true };
    this.particles = [];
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
  }

  onKey(e) {
    if ((e.key === 'r' || e.key === 'R') && this.state === 'gameover') this.resetGame();
  }

  resetGame() {
    // Keep the hip history: the kid is still in the same spot, so the
    // calibrated baselines are still valid.
    const keepState = this.hipHistory.length ? 'playing' : 'wait-pose';
    this.resetWorld();
    this.state = keepState;
    this.kidJumping = false;
    this.poseLostT = 0;
    this.messageT = 2.5;
    this.message = 'Move side to side to dodge - jump the low rocks!';
    this.prevRise = null;
    this.riseVel = 0;
    log('reset', { state: this.state });
  }

  loop(t) {
    if (!this.running) return;
    const dt = Math.min((t - this.lastT) / 1000, 0.05);
    this.lastT = t;
    this.update(dt);
    this.render(dt);
    requestAnimationFrame(this.loop);
  }

  // ---------- pseudo-3D projection ----------

  focal() {
    return this.H * FOCAL;
  }

  horizonY() {
    return this.H * HORIZON;
  }

  // Projects a world point (wx lateral, wy height, z depth) to screen px.
  project(wx, wy, z) {
    const f = this.focal();
    const s = f / Math.max(z, 0.5);
    return {
      x: this.W / 2 + wx * s,
      y: this.horizonY() + (CAM_H - wy) * s,
      scale: s,
    };
  }

  // Pixels per world unit at the player's depth (at current scale).
  playerPPU() {
    return this.focal() / Z_PLAYER;
  }

  update(dt) {
    const vw = this.video.videoWidth;
    if (this.tracker && vw) {
      this.tracker.update(this.video);
    }

    // Debug hook for automated tests: inject fake landmarks.
    const fake = window.__PRIMOS_FAKE_LM;
    const result = fake ? { landmarks: [fake] } : this.tracker ? this.tracker.lastResult : null;
    const metrics = getBodyMetrics(result ? result.landmarks : null);
    this.gameTime += dt;

    if (this.state === 'wait-pose' && metrics) {
      this.state = 'playing';
      this.messageT = 3;
      this.message = 'Move side to side to dodge - jump the low rocks!';
      this.baseline = metrics.hipY;
      this.xCenter = metrics.hipX;
      this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * metrics.torso));
      this.resetWorld();
      log('state', { from: 'wait-pose', to: 'playing' });
      audio.success();
    }

    if (this.state === 'playing') {
      this.updatePlaying(metrics, dt);
    }

    if (this.messageT > 0) this.messageT -= dt;
    if (this.shake > 0) this.shake = Math.max(0, this.shake - dt * 2);
    if (this.invulnT > 0) this.invulnT -= dt;
  }

  updatePlaying(metrics, dt) {
    const now = this.gameTime;
    const a = this.avatar;

    // A jump never lasts more than a few tenths of a second. If the jump
    // state persists longer, the baseline is stale: force a landing and
    // re-anchor the baselines to the current pose.
    if (this.kidJumping && now - this.jumpStartT > MAX_JUMP_DURATION) {
      const duration = now - this.jumpStartT;
      this.kidJumping = false;
      this.hipHistory = [];
      if (metrics) {
        this.baseline = metrics.hipY;
        this.xCenter = metrics.hipX;
        this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * metrics.torso));
      }
      log('forced-land', { duration: +duration.toFixed(2) });
    }

    if (metrics) {
      const lostFor = this.poseLostT;
      this.poseLostT = 0;
      if (this.wasPoseLost) {
        // Pose came back after a loss: re-anchor immediately so a kid who
        // moved while out of frame does not inherit stale baselines.
        this.wasPoseLost = false;
        this.kidJumping = false;
        this.hipHistory = [];
        this.baseline = metrics.hipY;
        this.xCenter = metrics.hipX;
        this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * metrics.torso));
        this.prevRise = null;
        this.riseVel = 0;
        log('recalibrate', { hipY: +metrics.hipY.toFixed(4), hipX: +metrics.hipX.toFixed(4), afterLoss: +lostFor.toFixed(2) });
      }

      const rise = this.baseline - metrics.hipY;

      // Rise velocity (EMA): a jump is a FAST upward hip movement.
      let instVel = 0;
      if (this.prevRise !== null && now > this.prevRiseT) {
        instVel = (rise - this.prevRise) / (now - this.prevRiseT);
      }
      const alpha = 1 - Math.exp(-dt / 0.05);
      this.riseVel += (instVel - this.riseVel) * alpha;
      this.prevRise = rise;
      this.prevRiseT = now;

      // Discrete jump action: one ballistic hop per fast upward crossing.
      if (!this.kidJumping && rise > this.jumpRise && this.riseVel > JUMP_MIN_VELOCITY) {
        this.kidJumping = true;
        this.jumpStartT = now;
        log('jump', { rise: +rise.toFixed(4), vel: +this.riseVel.toFixed(3) });
        if (a.onGround) {
          a.vy = -JUMP_IMPULSE * this.S;
          a.onGround = false;
          audio.jump();
        }
      } else if (this.kidJumping && rise < this.jumpRise * 0.4) {
        this.kidJumping = false;
        log('land', { rise: +rise.toFixed(4) });
      }

      // Dynamic calibration: while grounded, collect hip-y samples into a
      // sliding window and use the median as the jump baseline.
      if (!this.kidJumping) {
        this.hipHistory.push({ t: now, hipY: metrics.hipY, torso: metrics.torso });
        const cutoff = now - BASELINE_WINDOW;
        while (this.hipHistory.length && this.hipHistory[0].t < cutoff) {
          this.hipHistory.shift();
        }
        if (this.hipHistory.length) {
          this.baseline = median(this.hipHistory.map((s) => s.hipY));
          const torso = median(this.hipHistory.map((s) => s.torso));
          this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * torso));
        }
      }

      // Lane control: lean = how far the hips are from the calibrated
      // center (mirrored: the kid stepping to their right moves the
      // character right). The center adapts at two rates: quickly in the
      // middle lane, slowly while a side lane is held - so a held lean
      // keeps the lane for many seconds and walking to a new spot
      // self-corrects within a few seconds.
      const lean = this.xCenter - metrics.hipX;
      if (this.laneTarget === 0) {
        if (Math.abs(lean) > LANE_DEADZONE) {
          this.laneTarget = Math.sign(lean);
          log('lane', { to: this.laneTarget, lean: +lean.toFixed(4) });
        }
      } else if (Math.abs(lean) < LANE_RELEASE) {
        this.laneTarget = 0;
        log('lane', { to: 0, lean: +lean.toFixed(4) });
      } else if (Math.sign(lean) !== this.laneTarget && Math.abs(lean) > LANE_DEADZONE) {
        this.laneTarget = Math.sign(lean);
        log('lane', { to: this.laneTarget, lean: +lean.toFixed(4) });
      }
      const adaptTau = this.laneTarget === 0 ? X_CENTER_TAU_FAST : X_CENTER_TAU_SLOW;
      this.xCenter += (metrics.hipX - this.xCenter) * Math.min(1, dt / adaptTau);
    } else {
      this.poseLostT += dt;
      if (!this.wasPoseLost && this.poseLostT > POSE_LOST_GRACE) {
        this.wasPoseLost = true;
        log('pose-lost', { kidJumping: this.kidJumping });
      }
      this.prevRise = null;
      this.riseVel = 0;
    }

    // The world only advances while the kid is visible (fair freeze).
    const worldDt = metrics ? dt : 0;
    if (worldDt > 0 && this.state === 'playing') {
      this.updateWorld(worldDt);
    }

    // Avatar physics always run (real dt), so the hop always completes.
    this.updateAvatar(dt);

    // Telemetry for offline log parsing (10 Hz).
    if (now - this.lastLogT >= TELEMETRY_INTERVAL) {
      this.lastLogT = now;
      log('telemetry', {
        state: this.state,
        hipY: metrics ? +metrics.hipY.toFixed(4) : null,
        hipX: metrics ? +metrics.hipX.toFixed(4) : null,
        base: +this.baseline.toFixed(4),
        xC: +this.xCenter.toFixed(4),
        rise: metrics ? +(this.baseline - metrics.hipY).toFixed(4) : null,
        vel: +this.riseVel.toFixed(3),
        jump: this.kidJumping,
        lane: this.laneTarget,
        wx: +this.avatar.wx.toFixed(2),
        jumpPx: Math.round(this.avatar.jumpPx),
        hearts: this.hearts,
        score: this.score,
        stage: this.stageIndex,
        spd: +this.speed.toFixed(1),
        obs: this.obstacles.length,
        lost: +this.poseLostT.toFixed(2),
        derr: this.tracker ? this.tracker.errorCount : null,
      });
    }
  }

  updateWorld(dt) {
    this.speed = Math.min(WORLD_SPEED_MAX, WORLD_SPEED_START + this.score * 0.25);
    const dz = this.speed * dt;
    this.worldZ += dz;
    this.runPhase += dt * this.speed * 0.9;

    for (const o of this.obstacles) o.z -= dz;
    for (const d of this.decor) d.z -= dz;
    this.obstacles = this.obstacles.filter((o) => o.z > Z_NEAR);
    this.decor = this.decor.filter((d) => d.z > Z_NEAR);

    // Spawn obstacles ahead.
    if (!this.debugNoSpawn) {
      this.spawnCountdown -= dz;
      if (this.spawnCountdown <= 0) {
        this.spawnObstacle();
        const gap = SPAWN_GAP_MIN + Math.random() * (SPAWN_GAP_START - SPAWN_GAP_MIN);
        this.spawnCountdown = Math.max(SPAWN_GAP_MIN, gap - this.score * 0.15);
      }
    }

    // Spawn roadside decor.
    this.decorCountdown -= dz;
    if (this.decorCountdown <= 0) {
      this.spawnDecor();
      this.decorCountdown = 3 + Math.random() * 4;
    }

    // Collisions and passes: evaluated once when the obstacle reaches the
    // player plane, so only the kid's state at that instant matters.
    const jumpWorld = this.avatar.jumpPx / (this.playerPPU());
    for (const o of this.obstacles) {
      if (o.resolved || o.z > Z_PLAYER) continue;
      o.resolved = true;
      const sameLane = Math.abs(o.lane * LANE_W - this.avatar.wx) < LANE_W * 0.5;
      let hit = false;
      if (sameLane) {
        if (o.type === 'low') {
          hit = jumpWorld < LOW_H + LOW_CLEAR;
        } else {
          // High obstacle: safe standing under it, hit when jumping into it.
          hit = jumpWorld + PLAYER_H > HIGH_BOTTOM;
        }
      }
      if (hit) {
        // Geometric contact. Damage only outside the mercy window, but a
        // contact during invulnerability must not be scored as a pass.
        if (this.invulnT <= 0) {
          o.hit = true;
          this.hearts--;
          this.shake = 0.8;
          this.invulnT = INVULN_TIME;
          audio.hit();
          log('hit', { obstacle: o.type, lane: o.lane, hearts: this.hearts, jumpWorld: +jumpWorld.toFixed(2) });
          if (this.hearts <= 0) {
            this.state = 'gameover';
            log('state', { from: 'playing', to: 'gameover' });
            break;
          }
        }
      } else {
        this.score++;
        audio.pop();
        log('pass', { obstacle: o.type, lane: o.lane, score: this.score, hit: hit });
        this.checkStage();
      }
    }
  }

  checkStage() {
    const idx = Math.floor(this.score / STAGE_SCORE) % THEMES.length;
    if (idx !== this.stageIndex) {
      this.stageIndex = idx;
      this.messageT = 2.5;
      this.message = THEMES[idx].name + '!';
      audio.success();
      log('stage', { index: idx, name: THEMES[idx].name, score: this.score });
    }
  }

  spawnObstacle() {
    let type;
    let lane;
    if (this.debugNextObstacle) {
      type = this.debugNextObstacle.type;
      lane = this.debugNextObstacle.lane;
      this.debugNextObstacle = null;
    } else {
      type = Math.random() < 0.55 ? 'low' : 'high';
      lane = [-1, 0, 1][Math.floor(Math.random() * 3)];
      // Avoid an unfair same-lane high obstacle right after a low one.
      const prev = this.obstacles[this.obstacles.length - 1];
      if (prev && prev.lane === lane && prev.type === 'low' && type === 'high' && prev.z > Z_FAR - 10) {
        // Rotate to a different lane: (lane + 2) % 3 - 1 maps -1->0, 0->1, 1->-1.
        // (The old (lane + 1) % 3 - 1 was the identity on {-1, 0, 1} - a no-op.)
        lane = (lane + 2) % 3 - 1;
      }
    }
    this.obstacles.push({ z: Z_FAR, lane, type, resolved: false, hit: false });
  }

  spawnDecor() {
    const side = Math.random() < 0.5 ? -1 : 1;
    this.decor.push({
      z: Z_FAR + Math.random() * 10,
      side,
      off: LANE_W * 1.6 + Math.random() * 2.5,
      size: 2.2 + Math.random() * 1.8,
      kind: THEMES[this.stageIndex].decor,
    });
  }

  updateAvatar(dt) {
    const a = this.avatar;
    // Lane movement: smooth glide toward the target lane.
    const targetWx = this.laneTarget * LANE_W;
    a.wx += (targetWx - a.wx) * Math.min(1, dt * 7);

    // Hop arc (screen px at current scale).
    if (!a.onGround) {
      a.vy += GRAVITY * this.S * dt;
      a.jumpPx += -a.vy * dt; // vy is negative going up
      if (a.jumpPx <= 0) {
        a.jumpPx = 0;
        a.vy = 0;
        a.onGround = true;
        audio.land();
        log('touchdown', {});
      }
    }
  }

  // ---------- rendering ----------

  render(dt) {
    const ctx = this.ctx;
    const theme = THEMES[this.stageIndex];
    ctx.save();
    if (this.shake > 0) {
      ctx.translate((Math.random() - 0.5) * 20 * this.shake, (Math.random() - 0.5) * 20 * this.shake);
    }

    this.drawSky(theme);
    this.drawGround(theme);
    for (const d of this.decor) this.drawDecor(d, theme);
    // Far to near so nearer obstacles overlap correctly.
    const sorted = [...this.obstacles].sort((a, b) => b.z - a.z);
    for (const o of sorted) this.drawObstacle(o, theme);
    if (this.state === 'playing' || this.state === 'gameover' || this.state === 'wait-pose') {
      this.drawAvatar(theme);
    }
    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = '#ffd54a';
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    this.drawHud(theme);
    this.drawMessages();
  }

  drawSky(theme) {
    const ctx = this.ctx;
    const hy = this.horizonY();
    const grad = ctx.createLinearGradient(0, 0, 0, hy);
    grad.addColorStop(0, theme.skyTop);
    grad.addColorStop(1, theme.skyHorizon);
    ctx.fillStyle = grad;
    ctx.fillRect(-50, -50, this.W + 100, hy + 50);
    // A few clouds (park/snow skies)
    if (theme.decor === 'tree' || theme.decor === 'pine') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      for (const [cx, cy, r] of [[0.2, 0.12, 1], [0.55, 0.07, 0.8], [0.8, 0.16, 1.1]]) {
        const x = cx * this.W + Math.sin(this.gameTime * 0.05 + cx * 10) * 20 * this.S;
        const y = cy * this.H;
        const rr = r * 30 * this.S;
        ctx.beginPath();
        ctx.ellipse(x, y, rr * 1.6, rr * 0.7, 0, 0, Math.PI * 2);
        ctx.ellipse(x - rr, y + rr * 0.2, rr, rr * 0.55, 0, 0, Math.PI * 2);
        ctx.ellipse(x + rr, y + rr * 0.2, rr, rr * 0.55, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Volcano glow on the horizon
    if (theme.decor === 'rock') {
      const grad2 = ctx.createLinearGradient(0, hy - 60 * this.S, 0, hy);
      grad2.addColorStop(0, 'rgba(255, 80, 20, 0)');
      grad2.addColorStop(1, 'rgba(255, 120, 30, 0.55)');
      ctx.fillStyle = grad2;
      ctx.fillRect(-50, hy - 60 * this.S, this.W + 100, 60 * this.S);
    }
  }

  drawGround(theme) {
    const ctx = this.ctx;
    const hy = this.horizonY();
    const grad = ctx.createLinearGradient(0, hy, 0, this.H);
    grad.addColorStop(0, theme.groundDark);
    grad.addColorStop(0.25, theme.ground);
    grad.addColorStop(1, theme.ground);
    ctx.fillStyle = grad;
    ctx.fillRect(-50, hy, this.W + 100, this.H - hy + 50);

    // Moving stripes across the ground give the speed sensation.
    ctx.strokeStyle = theme.stripe;
    ctx.lineWidth = 2 * this.S;
    const span = Z_FAR - Z_NEAR;
    for (let i = 0; i < 14; i++) {
      let z = Z_NEAR + (((i * 5.5 - this.worldZ) % span) + span) % span;
      const p = this.project(0, 0, z);
      if (p.y > hy + 2 && p.y < this.H + 10) {
        ctx.globalAlpha = Math.min(1, (p.y - hy) / (this.H * 0.25));
        ctx.beginPath();
        ctx.moveTo(-50, p.y);
        ctx.lineTo(this.W + 50, p.y);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // Lane dividers converging at the vanishing point.
    const vp = { x: this.W / 2, y: hy };
    ctx.strokeStyle = theme.laneLine;
    ctx.lineWidth = 3 * this.S;
    for (const wx of [-LANE_W / 2, LANE_W / 2]) {
      const p = this.project(wx, 0, Z_PLAYER);
      const dx = p.x - vp.x;
      const dy = p.y - vp.y;
      const t = (this.H + 50 - vp.y) / dy;
      ctx.beginPath();
      ctx.moveTo(vp.x, vp.y);
      ctx.lineTo(vp.x + dx * t, vp.y + dy * t);
      ctx.stroke();
    }
    // Road edges
    ctx.globalAlpha = 0.6;
    for (const wx of [-LANE_W * 1.5, LANE_W * 1.5]) {
      const p = this.project(wx, 0, Z_PLAYER);
      const dx = p.x - vp.x;
      const dy = p.y - vp.y;
      const t = (this.H + 50 - vp.y) / dy;
      ctx.beginPath();
      ctx.moveTo(vp.x, vp.y);
      ctx.lineTo(vp.x + dx * t, vp.y + dy * t);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  drawDecor(d, theme) {
    const ctx = this.ctx;
    const base = this.project(d.side * d.off, 0, d.z);
    const s = base.scale;
    const h = d.size * s;
    if (base.y < this.horizonY() - 10 || base.y > this.H + h) return;
    const x = base.x;
    const y = base.y;
    if (d.kind === 'pine') {
      // Snowy pine: stacked triangles
      ctx.fillStyle = theme.trunk;
      ctx.fillRect(x - 0.08 * s, y - h * 0.25, 0.16 * s, h * 0.25);
      for (let i = 0; i < 3; i++) {
        const ty = y - h * (0.2 + i * 0.26);
        const tw = h * (0.34 - i * 0.08);
        ctx.fillStyle = i === 2 ? theme.canopyDark : theme.canopy;
        ctx.beginPath();
        ctx.moveTo(x, ty - h * 0.34);
        ctx.lineTo(x - tw, ty);
        ctx.lineTo(x + tw, ty);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
        ctx.beginPath();
        ctx.moveTo(x, ty - h * 0.34);
        ctx.lineTo(x - tw * 0.55, ty - h * 0.12);
        ctx.lineTo(x + tw * 0.55, ty - h * 0.12);
        ctx.closePath();
        ctx.fill();
      }
    } else if (d.kind === 'rock') {
      // Volcano rock: jagged dark boulder with a red glow crack
      ctx.fillStyle = theme.canopyDark;
      ctx.beginPath();
      ctx.moveTo(x - h * 0.4, y);
      ctx.lineTo(x - h * 0.25, y - h * 0.55);
      ctx.lineTo(x, y - h * 0.75);
      ctx.lineTo(x + h * 0.3, y - h * 0.5);
      ctx.lineTo(x + h * 0.42, y);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 90, 30, 0.8)';
      ctx.lineWidth = Math.max(1.5, 0.03 * s);
      ctx.beginPath();
      ctx.moveTo(x - h * 0.1, y - h * 0.1);
      ctx.lineTo(x + h * 0.05, y - h * 0.35);
      ctx.lineTo(x - h * 0.05, y - h * 0.55);
      ctx.stroke();
    } else {
      // Oak (dehesa) or round park tree: trunk + broad canopy
      ctx.fillStyle = theme.trunk;
      ctx.fillRect(x - 0.09 * s, y - h * 0.45, 0.18 * s, h * 0.45);
      ctx.fillStyle = theme.canopy;
      ctx.beginPath();
      ctx.ellipse(x, y - h * 0.72, h * 0.42, h * 0.32, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = theme.canopyDark;
      ctx.beginPath();
      ctx.ellipse(x - h * 0.18, y - h * 0.62, h * 0.22, h * 0.18, 0, 0, Math.PI * 2);
      ctx.ellipse(x + h * 0.2, y - h * 0.8, h * 0.2, h * 0.16, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Draws a world-space box (obstacle) with front, top and side faces.
  drawBox(laneX, w, zFront, depth, yBottom, yTop, colFront, colTop, colSide) {
    const ctx = this.ctx;
    const zBack = zFront + depth;
    const x0 = laneX - w / 2;
    const x1 = laneX + w / 2;
    const fbl = this.project(x0, yBottom, zFront);
    const fbr = this.project(x1, yBottom, zFront);
    const ftl = this.project(x0, yTop, zFront);
    const ftr = this.project(x1, yTop, zFront);
    const btl = this.project(x0, yTop, zBack);
    const btr = this.project(x1, yTop, zBack);
    const bbr = this.project(x1, yBottom, zBack);
    // Top face
    ctx.fillStyle = colTop;
    ctx.beginPath();
    ctx.moveTo(ftl.x, ftl.y);
    ctx.lineTo(ftr.x, ftr.y);
    ctx.lineTo(btr.x, btr.y);
    ctx.lineTo(btl.x, btl.y);
    ctx.closePath();
    ctx.fill();
    // Side face (right)
    ctx.fillStyle = colSide;
    ctx.beginPath();
    ctx.moveTo(ftr.x, ftr.y);
    ctx.lineTo(btr.x, btr.y);
    ctx.lineTo(bbr.x, bbr.y);
    ctx.lineTo(fbr.x, fbr.y);
    ctx.closePath();
    ctx.fill();
    // Front face
    ctx.fillStyle = colFront;
    ctx.beginPath();
    ctx.moveTo(fbl.x, fbl.y);
    ctx.lineTo(fbr.x, fbr.y);
    ctx.lineTo(ftr.x, ftr.y);
    ctx.lineTo(ftl.x, ftl.y);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(20, 12, 8, 0.8)';
    ctx.lineWidth = Math.max(1.5, 2.5 * this.S * (fbl.scale / this.playerPPU()));
    ctx.stroke();
  }

  drawObstacle(o, theme) {
    const laneX = o.lane * LANE_W;
    if (o.type === 'low') {
      // Boulder/log to jump over
      this.drawBox(laneX, LANE_W * 0.75, o.z, 1.4, 0, LOW_H, theme.low, theme.lowTop, theme.low);
      // Warning stripe on the front face
      const p = this.project(laneX, LOW_H * 0.55, o.z);
      const s = p.scale;
      fillStripe(this.ctx, p.x, p.y, LANE_W * 0.75 * s, 0.12 * s, 'rgba(255, 220, 60, 0.85)');
    } else {
      // High bar/branch: safe underneath, dangerous to jump into
      this.drawBox(laneX, LANE_W * 0.9, o.z, 1.0, HIGH_BOTTOM, HIGH_BOTTOM + 0.45, theme.high, theme.highTop, theme.high);
      // Hanging leaves below the bar so it reads as "do not jump here"
      const ctx = this.ctx;
      const p = this.project(laneX, HIGH_BOTTOM, o.z);
      const s = p.scale;
      ctx.fillStyle = theme.canopy;
      for (let i = -2; i <= 2; i++) {
        ctx.beginPath();
        ctx.ellipse(p.x + i * 0.28 * s, p.y + 0.18 * s, 0.16 * s, 0.24 * s, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  drawAvatar(theme) {
    const ctx = this.ctx;
    const S = this.S;
    const a = this.avatar;
    const feet = this.project(a.wx, 0, Z_PLAYER);
    const ppu = this.playerPPU();
    const charH = PLAYER_H * ppu;
    const x = feet.x;
    const feetY = feet.y - a.jumpPx;
    const running = a.onGround && this.state === 'playing';

    // Shadow on the ground (stays on the ground while jumping)
    ctx.save();
    ctx.globalAlpha = Math.max(0.1, 0.3 - a.jumpPx / (charH * 2));
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.ellipse(feet.x, feet.y + 4 * S, charH * 0.22, charH * 0.05, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Invulnerability flashing
    if (this.invulnT > 0 && Math.floor(this.gameTime * 10) % 2 === 0) {
      ctx.globalAlpha = 0.45;
    }

    const bob = running ? Math.sin(this.runPhase * 2) * charH * 0.02 : 0;
    const hipY = feetY - charH * 0.42 + bob;
    const bodyCY = feetY - charH * 0.62 + bob;
    const headR = charH * 0.17;
    const headCY = bodyCY - charH * 0.24;

    // Legs (blue overalls) with brown shoes, running cycle / tucked in air
    ctx.strokeStyle = '#2a4bd7';
    ctx.lineWidth = charH * 0.09;
    ctx.lineCap = 'round';
    for (let i = 0; i < 2; i++) {
      const hipX = x + (i === 0 ? -1 : 1) * charH * 0.07;
      let footX;
      let footY;
      if (running) {
        const ph = this.runPhase + i * Math.PI;
        footX = x + Math.sin(ph) * charH * 0.13;
        footY = feetY - Math.max(0, Math.cos(ph)) * charH * 0.1;
      } else {
        footX = x + (i === 0 ? -1 : 1) * charH * 0.12;
        footY = feetY - charH * 0.08;
      }
      ctx.beginPath();
      ctx.moveTo(hipX, hipY);
      ctx.lineTo(footX, footY);
      ctx.stroke();
      ctx.fillStyle = '#6b3f1d';
      ctx.beginPath();
      ctx.ellipse(footX, footY + charH * 0.02, charH * 0.07, charH * 0.035, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Body: red shirt, blue overalls with crossed back straps
    ctx.fillStyle = '#e52521';
    ctx.beginPath();
    ctx.ellipse(x, bodyCY, charH * 0.19, charH * 0.22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#2a4bd7';
    ctx.beginPath();
    ctx.ellipse(x, bodyCY + charH * 0.06, charH * 0.13, charH * 0.13, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#2a4bd7';
    ctx.lineWidth = charH * 0.045;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(x + side * charH * 0.14, bodyCY - charH * 0.16);
      ctx.lineTo(x - side * charH * 0.05, bodyCY + charH * 0.02);
      ctx.stroke();
    }

    // Arms: red sleeves with skin hands, swinging opposite the legs
    ctx.strokeStyle = '#e52521';
    ctx.lineWidth = charH * 0.07;
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const shoulderX = x + side * charH * 0.17;
      const shoulderY = bodyCY - charH * 0.08;
      let handX;
      let handY;
      if (running) {
        const ph = this.runPhase + (i === 0 ? Math.PI : 0);
        handX = shoulderX + side * charH * 0.1 + Math.sin(ph) * charH * 0.06;
        handY = shoulderY + charH * 0.16 + Math.cos(ph) * charH * 0.05;
      } else {
        handX = shoulderX + side * charH * 0.12;
        handY = shoulderY - charH * 0.06;
      }
      ctx.beginPath();
      ctx.moveTo(shoulderX, shoulderY);
      ctx.lineTo(handX, handY);
      ctx.stroke();
      ctx.fillStyle = '#ffbf69';
      ctx.beginPath();
      ctx.arc(handX, handY, charH * 0.045, 0, Math.PI * 2);
      ctx.fill();
    }

    // Head from behind: skin circle, ears, hair, red cap dome (no face)
    ctx.fillStyle = '#ffbf69';
    ctx.beginPath();
    ctx.arc(x, headCY, headR, 0, Math.PI * 2);
    ctx.fill();
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(x + side * headR * 0.95, headCY + headR * 0.15, headR * 0.18, headR * 0.28, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#5a3a1a';
    ctx.beginPath();
    ctx.ellipse(x, headCY + headR * 0.42, headR * 0.88, headR * 0.62, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e52521';
    ctx.beginPath();
    ctx.arc(x, headCY - headR * 0.18, headR * 1.02, Math.PI, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(x - headR * 1.02, headCY - headR * 0.22, headR * 2.04, headR * 0.18);

    ctx.globalAlpha = 1;
  }

  drawHeart(x, y, size, filled) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size / 32, size / 32);
    ctx.beginPath();
    ctx.moveTo(0, 12);
    ctx.bezierCurveTo(-24, -4, -14, -22, 0, -8);
    ctx.bezierCurveTo(14, -22, 24, -4, 0, 12);
    ctx.closePath();
    ctx.fillStyle = filled ? '#ff4d6d' : 'rgba(255, 255, 255, 0.25)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = filled ? '#c9184a' : 'rgba(255, 255, 255, 0.4)';
    ctx.stroke();
    ctx.restore();
  }

  drawHud(theme) {
    if (this.state !== 'playing' && this.state !== 'gameover') return;
    const S = this.S;
    this.drawText('Score: ' + this.score, 24, 40 * S, 36 * S, '#ffffff', 'left');
    this.drawText(theme.name, this.W / 2, 40 * S, 30 * S, '#ffe66d', 'center');
    for (let i = 0; i < START_HEARTS; i++) {
      this.drawHeart(this.W - 40 - i * 44 * S, 42 * S, 34 * S, i < this.hearts);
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
      return;
    }

    if (this.state === 'gameover') {
      this.drawPanel(cx, cy, 560 * S, 270 * S);
      this.drawText('Good try!', cx, cy - 85 * S, 48 * S, '#ffe66d');
      this.drawText('Score: ' + this.score, cx, cy - 25 * S, 32 * S);
      this.drawText('Press R to play again', cx, cy + 35 * S, 28 * S, '#9bf0e7');
      this.drawText('Esc for the menu', cx, cy + 80 * S, 24 * S);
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

// Helper: horizontal warning stripe centered at (x, y).
function fillStripe(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(x - w / 2, y - h / 2, w, h);
}

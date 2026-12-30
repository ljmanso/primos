// Jump Jump: a side-scrolling runner controlled by body jumps.
// The world scrolls left; the character runs in place with animated legs.
// Mario-style visuals: a plumber with a red cap and overalls, brick-block
// platforms, block-pattern ground and grumpy mushroom enemies ("grumps").
//
// Levels are hand-authored in levels.yaml (loaded at startup, with a
// built-in default level as fallback). Each level is a fixed sequence of
// features at authored distances with an authored scroll speed: coins
// (floor, air, and on platforms), platforms to jump on top of (hitting the
// side costs a heart but boosts you up), holes to jump over (fall in =
// lose a heart) and grump enemies. Grumps can be jumped over, or defeated
// by landing on their head (stomp: points + a small bounce); touching one
// from the side costs a heart. Reaching the finish line advances to the
// next level; after the last level the game loops back to the first.
//
// Jumping is a DISCRETE ACTION: a fast upward hip movement (velocity-gated
// edge detection against the dynamically calibrated baseline) triggers one
// fixed ballistic arc (impulse + gravity). The character ALWAYS returns to
// the floor - there is no way to keep it flying. The ground baseline
// calibrates dynamically from a sliding window of grounded hip samples
// (median); jump samples are frozen out of the window. A jump state lasting
// longer than MAX_JUMP_DURATION means a stale baseline: force a landing and
// re-anchor. Press S for the skeleton overlay, R to restart after a game
// over, L to download the diagnostics log, M to mute, Esc for the menu.
//
// Debug hooks for automated tests: window.__PRIMOS_FAKE_LM (fake pose),
// game.debugNextFeature ('hole'|'platform'|'coins-floor'|'coins-air'|'enemy'),
// game.debugFeatureParams ({w, h} overrides, px at current scale).

import {
  getPoseLandmarker,
  PoseTracker,
  getBodyMetrics,
  drawSkeleton as drawSkeletonOverlay,
} from '../pose.js';
import { computeContainRect, drawVideoMirrored } from '../camera.js';
import { log } from '../diag.js';
import * as audio from '../audio.js';
import { parse as parseYaml } from '../../vendor/yaml/yaml.bundle.mjs';

// ---------- tuning (adjust these for your kid) ----------
const BASELINE_WINDOW = 2.0;    // seconds of grounded hip history for the dynamic baseline
const JUMP_TORSO_FRACTION = 0.3; // a "jump" = hips rise this fraction of torso length
const MIN_JUMP_RISE = 0.035;     // clamps for the jump threshold (normalized units)
const MAX_JUMP_RISE = 0.1;
const MAX_JUMP_DURATION = 1.5;   // seconds; longer "jumps" mean a stale baseline -> force land
const TELEMETRY_INTERVAL = 0.1;  // seconds between diagnostics log samples
const GRAVITY = 2200;            // px/s^2 at 720p; jump arc
const JUMP_IMPULSE = 1100;       // px/s at 720p; ~1.0s airtime, ~275px height
const JUMP_MIN_VELOCITY = 0.25;  // normalized hip-rise per second; action gate
const JUMP_BUFFER_MAX_AGE = 1.0; // seconds; safety cap on how long a buffered jump survives
const START_HEARTS = 3;
const HIT_PAUSE = 1.1;          // seconds the world freezes after losing a life
const POSE_LOST_GRACE = 1.0;     // seconds before showing the "I can't see you" warning
const INVULN_TIME = 1.5;         // seconds of mercy after a mistake
const COIN_R = 14;               // px at 720p
const PX_PER_M = 100;            // 720p px per level meter (levels.yaml distances)
const LEVEL_CLEAR_PAUSE = 2.5;   // seconds the world freezes on level complete
const DEFAULT_SPEED = 200;       // px/s at 720p; used if a level omits speed
const ENEMY_R = 42;              // px at 720p; grump half-width
const ENEMY_H = 58;              // px at 720p; grump height (collision top)
const STOMP_BAND = 24;           // px at 720p; feet this far below the grump's
                                  // top while falling still count as a stomp
const STOMP_BOUNCE = 0.45;       // fraction of JUMP_IMPULSE for the stomp bounce
const SQUASH_TIME = 0.45;        // seconds a stomped grump stays visible

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export class JumpGame {
  constructor({ video, canvas, onExit }) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onExit = onExit;
    this.W = canvas.width;
    this.H = canvas.height;
    this.S = this.H / 720;
    this.groundY = this.H * 0.82;

    this.state = 'loading'; // loading | wait-pose | playing | gameover | error
    this.statusText = 'Loading pose model...';
    this.tracker = null;

    // Calibration / action recognition state
    this.baseline = 0;
    this.jumpRise = 0.06;
    this.kidJumping = false;
    this.jumpStartT = 0;
    this.jumpBufferedT = null; // gameTime of a jump triggered while airborne
    this.hipHistory = []; // {t, hipY, torso} samples taken while grounded
    this.wasPoseLost = false;
    this.lastLogT = 0;
    this.prevRise = null;
    this.prevRiseT = 0;
    this.riseVel = 0;
    this.newSample = true;
    this.lastDetectionSeq = -1;

    // Game state
    this.hearts = START_HEARTS;
    this.poseLostT = 0;
    this.shake = 0;
    this.showSkeleton = false;
    this.messageT = 0;
    this.message = '';
    this.pauseT = 0;       // world freeze after losing a life

    // Level state (hand-authored levels from levels.yaml, loaded in start())
    this.levels = null;
    this.levelIndex = 0;
    this.level = null;
    this.levelFeatures = []; // current level's features, sorted by distance
    this.featureCursor = 0;
    this.levelDistance = 0;  // 720p px traveled within the current level
    this.levelClearT = 0;    // >0 while the level-complete banner freezes the world

    // Debug hooks (used by automated tests)
    this.debugNextFeature = null;
    this.debugFeatureParams = null;
    this.debugNoBonusCoins = false;
    this.debugNoLevelClear = false; // tests: never trigger the level-complete flow
    this.debugNoSpawns = false;     // tests: never spawn authored level features

    this.running = false;
    this.lastT = 0;
    this.gameTime = 0;
    this.rect = null;
    this.loop = this.loop.bind(this);
    this.boundKey = (e) => this.onKey(e);

    this.resetWorld();
  }

  resetWorld() {
    this.holes = [];       // {x, w}
    this.platforms = [];   // {x, y, w, h}
    this.coins = [];       // {x, y, r, taken, phase}
    this.obstacles = [];   // grump enemies {x, r, h, passed, hit, touched, stomped, squashT, phase}
    this.particles = [];   // coin sparkles
    this.coinsCollected = 0;
    this.score = 0;
    this.invulnT = 0;
    this.pauseT = 0;
    this.distance = 0;     // 720p px traveled in total (telemetry)
    this.runPhase = 0;
    this.worldSpeed = DEFAULT_SPEED * this.S;
    this.avatar = { x: this.W * 0.25, y: this.groundY, vy: 0, onGround: true };
  }

  async start() {
    this.running = true;
    window.addEventListener('keydown', this.boundKey);
    this.lastT = performance.now();
    requestAnimationFrame(this.loop);
    try {
      const levelsP = this.loadLevels();
      const landmarker = await getPoseLandmarker();
      if (!this.running) return;
      this.tracker = new PoseTracker(landmarker);
      this.levels = await levelsP;
      if (!this.running) return;
      this.resetWorld();
      this.loadLevel(0);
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
    const airH = this.groundY - this.avatar.y;
    this.W = w;
    this.H = h;
    this.S = h / 720;
    this.groundY = h * 0.82;
    this.avatar.x *= sx;
    this.avatar.y = this.groundY - airH * sy;
    this.avatar.vy *= sy;
    for (const f of [...this.holes, ...this.platforms, ...this.coins, ...this.obstacles]) {
      f.x *= sx;
      if (f.w !== undefined) f.w *= sx;
      if (f.h !== undefined) { f.h *= sy; f.y = this.groundY - f.h; }
      if (f.r !== undefined) f.r *= sy; // radii scale with S (height), like halfW and pickup ranges
      if (f.y !== undefined && f.h === undefined) f.y *= sy;
    }
    if (this.level) this.worldSpeed = (this.level.speed || DEFAULT_SPEED) * this.S;
    this.rect = null;
  }

  onKey(e) {
    if (e.key === 's' || e.key === 'S') this.showSkeleton = !this.showSkeleton;
    if ((e.key === 'r' || e.key === 'R') && this.state === 'gameover') this.resetGame();
  }

  resetGame() {
    // Keep the hip history: the kid is still in the same spot, so the
    // dynamically calibrated baseline is still valid.
    this.state = this.hipHistory.length ? 'playing' : 'wait-pose';
    this.kidJumping = false;
    this.jumpBufferedT = null;
    this.poseLostT = 0;
    this.prevRise = null;
    this.riseVel = 0;
    this.resetWorld();
    if (this.levels) this.loadLevel(this.levelIndex); // retry the current level
    this.messageT = 2.5;
    this.message = 'Run! Jump the holes and stomp the grumps - grab the coins!';
    log('reset', { state: this.state });
  }

  // Load and validate levels.yaml; fall back to the built-in default level
  // when the file cannot be fetched or parsed (e.g. opened via file://).
  async loadLevels() {
    try {
      const res = await fetch('levels.yaml', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const levels = validateLevels(parseYaml(await res.text()));
      log('levels-loaded', { count: levels.length, source: 'levels.yaml' });
      return levels;
    } catch (e) {
      log('levels-fallback', { error: String((e && e.message) || e) });
      return FALLBACK_LEVELS;
    }
  }

  loadLevel(i) {
    const n = this.levels.length;
    this.levelIndex = ((i % n) + n) % n;
    this.level = this.levels[this.levelIndex];
    this.levelFeatures = this.level.features;
    this.featureCursor = 0;
    this.levelDistance = 0;
    this.levelClearT = 0;
    this.holes = [];
    this.platforms = [];
    this.coins = [];
    this.obstacles = [];
    this.particles = [];
    this.hearts = START_HEARTS;
    this.invulnT = 0;
    this.pauseT = 0;
    this.worldSpeed = (this.level.speed || DEFAULT_SPEED) * this.S;
    this.messageT = 3.0;
    this.message = 'Level ' + (this.levelIndex + 1) + ': ' + this.level.name;
    log('level', { index: this.levelIndex, name: this.level.name, speed: this.level.speed });
  }

  advanceLevel() {
    const wrapped = this.levelIndex + 1 >= this.levels.length;
    this.loadLevel(this.levelIndex + 1);
    if (wrapped) {
      this.messageT = 3.5;
      this.message = 'You finished all the levels! Starting again!';
    }
    log('level-advance', { to: this.levelIndex, wrapped });
  }

  loop(t) {
    if (!this.running) return;
    const dt = Math.min((t - this.lastT) / 1000, 0.05);
    this.lastT = t;
    this.update(dt);
    this.render(dt);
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
    const metrics = getBodyMetrics(result ? result.landmarks : null);
    // Did a new pose sample arrive this frame? With the debug hook every
    // frame counts (tests move the hips per frame); otherwise follow the
    // tracker's detection sequence, so jump velocity is measured per
    // detection interval rather than per render frame.
    const seq = this.tracker ? this.tracker.detectionSeq : -1;
    this.newSample = fake ? true : seq !== this.lastDetectionSeq;
    this.lastDetectionSeq = seq;
    this.gameTime += dt;

    if (this.state === 'wait-pose' && metrics) {
      this.state = 'playing';
      this.resetWorld();
      this.loadLevel(0);
      this.messageT = 2.5;
      this.message = 'Run! Jump the holes and stomp the grumps - grab the coins!';
      log('state', { from: 'wait-pose', to: 'playing' });
      audio.success();
    }

    if (this.state === 'playing') {
      this.updatePlaying(metrics, dt);
    }

    if (this.messageT > 0) this.messageT -= dt;
    if (this.pauseT > 0) this.pauseT -= dt;
    if (this.shake > 0) this.shake = Math.max(0, this.shake - dt * 2);
    if (this.levelClearT > 0) {
      this.levelClearT -= dt;
      if (this.levelClearT <= 0 && this.state === 'playing') this.advanceLevel();
    }
  }

  updatePlaying(metrics, dt) {
    const now = this.gameTime;
    const S = this.S;
    const a = this.avatar;

    // A jump never lasts more than a few tenths of a second. If the jump
    // state persists longer, the baseline is stale: force a landing and
    // re-anchor the baseline to the current pose.
    if (this.kidJumping && now - this.jumpStartT > MAX_JUMP_DURATION) {
      const duration = now - this.jumpStartT;
      this.kidJumping = false;
      this.hipHistory = [];
      if (metrics) {
        this.baseline = metrics.hipY;
        this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * metrics.torso));
      }
      log('forced-land', { duration: +duration.toFixed(2), hipY: metrics ? +metrics.hipY.toFixed(4) : null });
    }

    if (metrics) {
      const lostFor = this.poseLostT;
      this.poseLostT = 0;
      if (this.wasPoseLost) {
        // Pose came back after a loss: re-anchor immediately so a kid who
        // moved while out of frame does not inherit a stale baseline.
        this.wasPoseLost = false;
        this.kidJumping = false;
        this.hipHistory = [];
        this.baseline = metrics.hipY;
        this.jumpRise = Math.min(MAX_JUMP_RISE, Math.max(MIN_JUMP_RISE, JUMP_TORSO_FRACTION * metrics.torso));
        this.prevRise = null;
        this.riseVel = 0;
        log('recalibrate', { hipY: +metrics.hipY.toFixed(4), afterLoss: +lostFor.toFixed(2) });
      }

      const rise = this.baseline - metrics.hipY;

      // Rise velocity (EMA): a jump is a FAST upward hip movement, not a
      // slow position change. This velocity gate is the action recognition.
      // The EMA updates only on new pose samples, measured across the
      // interval between detections - not per render frame. Dividing a
      // detection's worth of movement by one frame's dt inflated the
      // velocity on slow machines (machine-speed-dependent gate), while
      // measuring from the last *change* missed jumps that begin right
      // after a static period. Static detections advance the clock, so a
      // jump after standing still is measured over one detection interval.
      if (this.prevRise === null) {
        this.prevRise = rise;
        this.prevRiseT = now;
      } else if (this.newSample) {
        const span = Math.max(now - this.prevRiseT, 1e-3);
        const instVel = (rise - this.prevRise) / span;
        const alpha = 1 - Math.exp(-span / 0.05);
        this.riseVel += (instVel - this.riseVel) * alpha;
        this.prevRise = rise;
        this.prevRiseT = now;
      }

      // Discrete jump action: a fast upward crossing of the threshold
      // triggers ONE ballistic arc. The character always returns to the floor.
      if (!this.kidJumping && rise > this.jumpRise && this.riseVel > JUMP_MIN_VELOCITY) {
        if (a.onGround) {
          this.kidJumping = true;
          this.jumpStartT = now;
          this.jumpBufferedT = null;
          a.vy = -JUMP_IMPULSE * S;
          a.onGround = false;
          audio.jump();
          log('jump', { rise: +rise.toFixed(4), vel: +this.riseVel.toFixed(3) });
        } else {
          // Avatar still airborne from the previous arc: buffer the kid's
          // jump briefly instead of swallowing it. kidJumping is deliberately
          // NOT latched here - latching froze baseline calibration for a jump
          // that produced no impulse.
          this.jumpBufferedT = now;
          log('jump-buffered', { rise: +rise.toFixed(4), vel: +this.riseVel.toFixed(3) });
        }
      } else if (this.kidJumping && rise < this.jumpRise * 0.4) {
        this.kidJumping = false;
        log('land', { rise: +rise.toFixed(4), airborne: +(now - this.jumpStartT).toFixed(2) });
      }

      // A buffered jump (triggered while the avatar was airborne) lives only
      // while the kid's own jump is still happening: cancel it when the kid
      // lands, or after a generous safety age. This way a jump started any
      // time during the avatar's arc still fires on touchdown instead of
      // being silently swallowed.
      if (this.jumpBufferedT !== null &&
          (rise < this.jumpRise * 0.4 || now - this.jumpBufferedT > JUMP_BUFFER_MAX_AGE)) {
        this.jumpBufferedT = null;
      }

      // Dynamic calibration: while grounded, collect hip samples into a
      // sliding window and use the median as the baseline.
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

      // Avatar follows the kid sideways (mirrored), in a narrow band.
      const targetX = this.W * 0.25 + (0.5 - metrics.hipX) * this.W * 0.12;
      const clampedX = Math.max(this.W * 0.15, Math.min(this.W * 0.35, targetX));
      a.x += (clampedX - a.x) * Math.min(1, dt * 5);
    } else {
      this.poseLostT += dt;
      if (!this.wasPoseLost && this.poseLostT > POSE_LOST_GRACE) {
        this.wasPoseLost = true;
        log('pose-lost', { kidJumping: this.kidJumping, avatarY: Math.round(a.y) });
      }
      this.prevRise = null;
      this.riseVel = 0;
    }

    // World scrolls only while the kid is visible (fair freeze on pose
    // loss), not during the pause after losing a life, and not during the
    // level-complete banner.
    const worldDt = metrics && this.pauseT <= 0 && this.levelClearT <= 0 ? dt : 0;
    if (worldDt > 0) {
      this.updateWorld(worldDt);
    }

    // Character physics always run (real dt), so the arc always completes.
    this.updateAvatarPhysics(dt, worldDt > 0);

    // Telemetry for offline log parsing (10 Hz).
    if (now - this.lastLogT >= TELEMETRY_INTERVAL) {
      this.lastLogT = now;
      log('telemetry', {
        state: this.state,
        hipY: metrics ? +metrics.hipY.toFixed(4) : null,
        base: +this.baseline.toFixed(4),
        jRise: +this.jumpRise.toFixed(4),
        rise: metrics ? +(this.baseline - metrics.hipY).toFixed(4) : null,
        vel: +this.riseVel.toFixed(3),
        jump: this.kidJumping,
        air: !a.onGround,
        avY: Math.round(a.y),
        gY: Math.round(this.groundY),
        lost: +this.poseLostT.toFixed(2),
        hist: this.hipHistory.length,
        coins: this.coinsCollected,
        spd: Math.round(this.worldSpeed),
        lvl: this.levelIndex,
        ld: Math.round(this.levelDistance),
        derr: this.tracker ? this.tracker.errorCount : null,
        age: this.tracker && this.tracker.lastSuccessT
          ? Math.round(performance.now() - this.tracker.lastSuccessT)
          : null,
      });
    }
  }

  updateWorld(dt) {
    const S = this.S;
    // Scroll speed is authored per level in levels.yaml (constant within a
    // level; difficulty progresses from level to level).
    const dx = this.worldSpeed * dt;
    this.distance += dx / S;
    this.levelDistance += dx / S;

    for (const h of this.holes) h.x -= dx;
    for (const p of this.platforms) p.x -= dx;
    for (const c of this.coins) { c.x -= dx; c.phase += dt * 6; }
    for (const o of this.obstacles) {
      o.x -= dx;
      o.phase += dt * 8;
      if (o.squashT > 0) o.squashT -= dt;
    }
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 500 * dt;
      p.life -= dt;
    }

    this.holes = this.holes.filter((h) => h.x + h.w > -60);
    this.platforms = this.platforms.filter((p) => p.x + p.w > -60);
    this.coins = this.coins.filter((c) => !c.taken && c.x > -60);
    this.obstacles = this.obstacles.filter((o) => !o.hit && !(o.stomped && o.squashT <= 0) && o.x > -o.r - 60);
    this.particles = this.particles.filter((p) => p.life > 0);

    if (this.invulnT > 0) this.invulnT -= dt;
    this.runPhase += dt * this.worldSpeed / (30 * S);

    // Debug hook for automated tests: spawn the requested feature now.
    if (this.debugNextFeature) {
      const params = this.debugFeatureParams || {};
      this.spawnLevelFeature({
        type: this.debugNextFeature,
        wpx: params.w,
        hpx: params.h,
        count: params.count,
        coins: true,
      }, this.W + 80 * S);
      this.debugNextFeature = null;
    }

    // Spawn authored features as their distance reaches the right edge.
    // Feature positions are in meters from the level start; an entity at
    // 720p position p appears at screen x = (p - levelDistance) * S.
    while (!this.debugNoSpawns && this.featureCursor < this.levelFeatures.length) {
      const f = this.levelFeatures[this.featureCursor];
      const ahead = f.at * PX_PER_M - this.levelDistance; // 720p px
      if (ahead > this.W / S + 100) break;
      this.spawnLevelFeature(f, ahead * S);
      this.featureCursor++;
    }

    // Level complete when the avatar crosses the finish line.
    if (this.level && !this.debugNoLevelClear && this.levelClearT <= 0) {
      const avatarWorld = this.levelDistance + this.avatar.x / S;
      if (avatarWorld >= this.level.length * PX_PER_M) {
        this.levelClearT = LEVEL_CLEAR_PAUSE;
        this.messageT = LEVEL_CLEAR_PAUSE;
        this.message = 'Level ' + (this.levelIndex + 1) + ' complete!';
        audio.success();
        log('level-clear', { level: this.levelIndex, score: this.score, coins: this.coinsCollected });
      }
    }
  }

  // Spawn one authored feature at screen x. Parameters come from
  // levels.yaml (meters); wpx/hpx are px overrides used by the debug hook.
  spawnLevelFeature(f, x) {
    const S = this.S;
    const type = f.type;
    if (type === 'hole') {
      const w = f.wpx || (f.width || 0.9) * PX_PER_M * S;
      this.holes.push({ x, w });
      // Bonus coins over the hole reward a well-timed jump. They sit in the
      // jump apex band so a jump timed over the hole sweeps up the group.
      if (f.coins && !this.debugNoBonusCoins) {
        this.spawnCoinLine(x + w / 2, this.groundY - 290 * S, f.count || 3, 36 * S);
      }
    } else if (type === 'platform') {
      const w = f.wpx || (f.width || 1.6) * PX_PER_M * S;
      const h = f.hpx || (f.height || 0.8) * PX_PER_M * S;
      const y = this.groundY - h;
      this.platforms.push({ x, y, w, h });
      if (f.coins !== false) {
        const n = f.count || Math.max(1, Math.round(w / (55 * S)) - 1);
        this.spawnCoinLine(x + w / 2, y - 35 * S, n, 45 * S);
      }
    } else if (type === 'coins' || type === 'coins-floor') {
      const n = f.count || 3;
      this.spawnCoinLine(x + 100 * S, this.groundY - 35 * S, n, 45 * S);
    } else if (type === 'coins-air') {
      // Arc in the jump apex band: a well-timed jump sweeps the pickup
      // through the whole group, so all the coins can be collected.
      const n = f.count || 3;
      this.spawnCoinLine(x + 100 * S, this.groundY - 280 * S, n, 36 * S, 40 * S);
    } else if (type === 'enemy' || type === 'spikes' || type === 'pipe') {
      const r = ENEMY_R * S;
      this.obstacles.push({
        x: x + r, r, h: ENEMY_H * S,
        passed: false, hit: false, touched: false,
        stomped: false, squashT: 0, phase: Math.random() * Math.PI * 2,
      });
    }
  }

  spawnCoinLine(cx, y, n, spacing, arc = 0) {
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n; // cell centers, so even 2-coin groups arc up
      this.coins.push({
        x: cx + (i - (n - 1) / 2) * spacing,
        y: y - Math.sin(t * Math.PI) * arc,
        r: COIN_R * this.S,
        taken: false,
        phase: Math.random() * Math.PI * 2,
      });
    }
  }

  // Support height under the character's center x: platform top, hole (null),
  // or the ground.
  groundInfoAt(x) {
    for (const p of this.platforms) {
      if (x >= p.x && x <= p.x + p.w) return { y: p.y, platform: p };
    }
    for (const h of this.holes) {
      if (x > h.x && x < h.x + h.w) return { y: null, hole: h };
    }
    return { y: this.groundY, platform: null, hole: null };
  }

  // Losing a life: sad sound + a short world pause + "Ouch!" message and
  // red flash, so the kid clearly notices. Mercy invulnerability included.
  loseLife(kind) {
    this.hearts--;
    this.shake = 0.8;
    this.invulnT = INVULN_TIME;
    this.pauseT = HIT_PAUSE;
    this.messageT = HIT_PAUSE;
    this.message = 'Ouch!';
    audio.sad();
    log(kind, { hearts: this.hearts });
    if (this.hearts <= 0) this.state = 'gameover';
  }

  updateAvatarPhysics(dt, worldActive) {
    const S = this.S;
    const a = this.avatar;
    const halfW = 26 * S;
    const prevY = a.y;

    // Ground following / falling
    const info = this.groundInfoAt(a.x);
    if (a.onGround) {
      if (info.y === null) {
        // Ran into a hole without jumping: damage at entry (speed-independent),
        // then dip and bounce out.
        a.onGround = false;
        a.vy = 0;
        if (worldActive && this.invulnT <= 0) {
          this.loseLife('fall');
        }
      } else if (info.y > a.y + 2) {
        a.onGround = false; // ground dropped away (ran off a platform)
        a.vy = 0;
      } else if (info.y >= a.y - 2) {
        a.y = info.y; // follow the surface
      }
      // else: support above the feet (platform side) - handled below
    }

    if (!a.onGround) {
      const impactVy = a.vy;
      a.vy += GRAVITY * S * dt;
      a.y += a.vy * dt;
      const land = this.groundInfoAt(a.x);
      // Land only when crossing the surface from above (never snap up from below)
      if (land.y !== null && a.vy >= 0 && prevY <= land.y && a.y >= land.y) {
        a.y = land.y;
        a.vy = 0;
        a.onGround = true;
        if (impactVy > 300 * S) audio.land();
        log('touchdown', { on: land.platform ? 'platform' : 'ground' });
        // Fire a jump the kid started while the avatar was still airborne
        // (buffered; cancelled above if the kid's own jump already ended).
        if (this.jumpBufferedT !== null) {
          this.jumpBufferedT = null;
          this.kidJumping = true;
          this.jumpStartT = this.gameTime;
          a.vy = -JUMP_IMPULSE * S;
          a.onGround = false;
          audio.jump();
          log('jump', { buffered: true });
        }
      }
      // Deep below ground level (in a hole, or ground vanished mid-fall):
      // bounce out. Damage was already applied at hole entry, if any.
      if (a.y > this.groundY + 90 * S) {
        a.y = this.groundY - 20 * S;
        a.vy = -JUMP_IMPULSE * S * 0.75;
        a.onGround = false;
      }
    }

    if (!worldActive) return; // no damage or pickups while the world is frozen

    // Platform side collision: bonk + boost on top (forgiving).
    // Only when entering from the left or falling short on top: once the
    // avatar's center passes the platform's right edge it is running off
    // the back end and must fall cleanly, not bonk.
    for (const p of this.platforms) {
      if (a.x + halfW > p.x && a.x <= p.x + p.w && a.y > p.y + 4 * S) {
        if (this.invulnT <= 0) {
          this.loseLife('bonk');
        }
        a.y = p.y;
        a.vy = -JUMP_IMPULSE * S * 0.5;
        a.onGround = false;
      }
    }

    // Grump enemy collisions: landing on a grump's head while falling
    // stomps it (defeated: points + a small bounce); any other contact
    // costs a heart. Jumping clean over one awards pass points.
    for (const o of this.obstacles) {
      if (o.stomped) continue;
      const dx = Math.abs(o.x - a.x);
      const top = this.groundY - o.h;
      if (dx < o.r + halfW && a.y > top - 4 * S) {
        // Geometric contact, even during mercy invulnerability: a touched
        // grump must never award "passed" points later (o.hit itself is
        // reserved for damaging hits - it removes the grump from the world).
        o.touched = true;
        if (a.vy > 0 && a.y < top + STOMP_BAND * S) {
          // Stomp: feet coming down onto the grump's head
          o.stomped = true;
          o.squashT = SQUASH_TIME;
          this.score += 10;
          a.vy = -JUMP_IMPULSE * S * STOMP_BOUNCE;
          a.onGround = false;
          audio.pop();
          log('stomp', { score: this.score });
        } else if (this.invulnT <= 0) {
          o.hit = true;
          this.loseLife('enemy-hit');
        }
      } else if (!o.passed && !o.touched && o.x + o.r < a.x - halfW) {
        o.passed = true;
        this.score += 5;
        audio.pop();
      }
    }

    // Coin pickups
    const cx = a.x;
    const cy = a.y - 55 * S;
    for (const c of this.coins) {
      if (c.taken) continue;
      if (Math.hypot(c.x - cx, c.y - cy) < c.r + 36 * S) {
        c.taken = true;
        this.coinsCollected++;
        this.score += 10;
        audio.coin();
        log('coin', { total: this.coinsCollected, score: this.score });
        for (let i = 0; i < 8; i++) {
          const ang = Math.random() * Math.PI * 2;
          const sp = 60 + Math.random() * 140;
          this.particles.push({
            x: c.x, y: c.y,
            vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 60,
            life: 0.3 + Math.random() * 0.25, maxLife: 0.55,
            r: 2 + Math.random() * 3,
          });
        }
      }
    }
  }

  render(dt) {
    const ctx = this.ctx;
    const S = this.S;
    ctx.save();
    if (this.shake > 0) {
      ctx.translate(
        (Math.random() - 0.5) * 30 * this.shake * S,
        (Math.random() - 0.5) * 30 * this.shake * S
      );
    }

    ctx.fillStyle = '#10102a';
    ctx.fillRect(-50, -50, this.W + 100, this.H + 100);
    if (this.rect) {
      drawVideoMirrored(ctx, this.video, this.rect);
      ctx.fillStyle = 'rgba(10, 10, 40, 0.35)';
      ctx.fillRect(-50, -50, this.W + 100, this.H + 100);
    }

    if (this.state === 'playing' || this.state === 'gameover') {
      this.drawGround();
      this.drawFinishLine();
      for (const p of this.platforms) this.drawPlatform(p);
      for (const c of this.coins) this.drawCoin(c);
      for (const o of this.obstacles) this.drawEnemy(o);
      for (const p of this.particles) {
        ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
        ctx.fillStyle = '#ffd54a';
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      this.drawAvatar();
    }
    if (this.showSkeleton && this.tracker && this.tracker.lastResult) {
      this.drawSkeleton();
    }

    this.drawHud();
    this.drawMessages();
    ctx.restore();

    // Red flash while the post-life-loss pause lasts, so the kid sees it.
    if (this.pauseT > 0) {
      ctx.fillStyle = 'rgba(255, 40, 40, ' + (0.2 * Math.min(1, this.pauseT / HIT_PAUSE)).toFixed(3) + ')';
      ctx.fillRect(0, 0, this.W, this.H);
    }
  }

  drawGround() {
    const ctx = this.ctx;
    const S = this.S;
    const gy = this.groundY;
    const depth = this.H - gy + 50;
    // Pit darkness below the ground line
    for (const h of this.holes) {
      const grad = ctx.createLinearGradient(0, gy, 0, this.H);
      grad.addColorStop(0, '#1a1a2e');
      grad.addColorStop(1, '#0d0d1f');
      ctx.fillStyle = grad;
      ctx.fillRect(h.x, gy, h.w, depth);
    }
    // Ground segments between holes
    const segs = [];
    let cursor = -50;
    const sorted = [...this.holes].sort((a, b) => a.x - b.x);
    for (const h of sorted) {
      if (h.x > cursor) segs.push([cursor, Math.min(h.x, this.W + 50)]);
      cursor = Math.max(cursor, h.x + h.w);
    }
    if (cursor < this.W + 50) segs.push([cursor, this.W + 50]);
    // Super Mario style block-pattern ground
    const bw = 56 * S; // block width
    const bh = 36 * S; // block height
    for (const [x0, x1] of segs) {
      if (x1 <= x0) continue;
      ctx.fillStyle = '#b26a1f';
      ctx.fillRect(x0, gy, x1 - x0, depth);
      ctx.strokeStyle = '#6e3f10';
      ctx.lineWidth = 2.5 * S;
      let row = 0;
      for (let y = gy + bh; y < this.H + 50; y += bh, row++) {
        ctx.beginPath();
        ctx.moveTo(x0, y);
        ctx.lineTo(x1, y);
        ctx.stroke();
        const offset = (row % 2) * (bw / 2);
        for (let x = x0 + offset; x < x1; x += bw) {
          ctx.beginPath();
          ctx.moveTo(x, y - bh);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
      }
      // Lighter top strip with a dark outline along the surface
      ctx.fillStyle = '#d98a2b';
      ctx.fillRect(x0, gy, x1 - x0, 7 * S);
      ctx.fillStyle = '#2b1a0e';
      ctx.fillRect(x0, gy, x1 - x0, 3 * S);
    }
    // Pit walls: dirt-colored edges so holes read as deep pits
    for (const h of this.holes) {
      ctx.fillStyle = '#8a4f16';
      ctx.fillRect(h.x - 6 * S, gy, 6 * S, depth);
      ctx.fillRect(h.x + h.w, gy, 6 * S, depth);
      ctx.fillStyle = '#2b1a0e';
      ctx.fillRect(h.x - 6 * S, gy, 6 * S, 3 * S);
      ctx.fillRect(h.x + h.w, gy, 6 * S, 3 * S);
    }
  }

  drawPlatform(p) {
    const ctx = this.ctx;
    const S = this.S;
    const bottom = this.groundY + 4 * S;
    const h = bottom - p.y;
    // Super Mario style brick column
    ctx.fillStyle = '#c84c0c';
    ctx.beginPath();
    ctx.roundRect(p.x, p.y, p.w, h, 4 * S);
    ctx.fill();
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(p.x, p.y, p.w, h, 4 * S);
    ctx.clip();
    // Mortar: horizontal courses with staggered vertical joints
    ctx.strokeStyle = 'rgba(26, 13, 8, 0.55)';
    ctx.lineWidth = 2 * S;
    const courseH = 18 * S;
    const brickW = 36 * S;
    let row = 0;
    for (let y = p.y + courseH; y < bottom; y += courseH, row++) {
      ctx.beginPath();
      ctx.moveTo(p.x, y);
      ctx.lineTo(p.x + p.w, y);
      ctx.stroke();
      const offset = (row % 2) * (brickW / 2);
      for (let x = p.x + offset; x < p.x + p.w; x += brickW) {
        ctx.beginPath();
        ctx.moveTo(x, y - courseH);
        ctx.lineTo(x, y);
        ctx.stroke();
      }
    }
    // Lighter top course
    ctx.fillStyle = '#e8830c';
    ctx.fillRect(p.x, p.y, p.w, 6 * S);
    ctx.restore();
    ctx.strokeStyle = '#1a0d08';
    ctx.lineWidth = 3 * S;
    ctx.beginPath();
    ctx.roundRect(p.x, p.y, p.w, h, 4 * S);
    ctx.stroke();
  }

  drawCoin(c) {
    const ctx = this.ctx;
    const spin = Math.max(0.15, Math.abs(Math.cos(c.phase)));
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.scale(spin, 1);
    ctx.fillStyle = '#ffd54a';
    ctx.strokeStyle = '#e65100';
    ctx.lineWidth = 3 * this.S;
    ctx.beginPath();
    ctx.arc(0, 0, c.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#ffecb3';
    ctx.beginPath();
    ctx.arc(0, 0, c.r * 0.55, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.ellipse(-c.r * 0.3, -c.r * 0.35, c.r * 0.18, c.r * 0.3, -0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  drawFinishLine() {
    if (!this.level) return;
    const S = this.S;
    const x = (this.level.length * PX_PER_M - this.levelDistance) * S;
    if (x < -60 * S || x > this.W + 60 * S) return;
    const ctx = this.ctx;
    const cell = 18 * S;
    const top = this.groundY - 216 * S;
    // Checkered strip marking the end of the level
    for (let r = 0; r < 12; r++) {
      for (let c = 0; c < 2; c++) {
        ctx.fillStyle = (r + c) % 2 === 0 ? '#ffffff' : '#222222';
        ctx.fillRect(x + (c - 1) * cell, top + r * cell, cell, cell);
      }
    }
  }

  drawEnemy(o) {
    const ctx = this.ctx;
    const S = this.S;
    const gy = this.groundY;
    const h = o.h;
    ctx.save();
    ctx.translate(o.x, gy);
    if (o.stomped) {
      // Flattened and fading out after a stomp
      ctx.globalAlpha = Math.max(0, Math.min(1, o.squashT / SQUASH_TIME));
      ctx.scale(1.15, 0.28);
    }
    // Feet with a little walk cycle while active
    if (!o.stomped) {
      ctx.fillStyle = '#3b2314';
      for (let i = 0; i < 2; i++) {
        const ph = o.phase + i * Math.PI;
        const fx = (i === 0 ? -1 : 1) * o.r * 0.45 + Math.sin(ph) * 6 * S;
        const fy = -Math.max(0, Math.cos(ph)) * 5 * S;
        ctx.beginPath();
        ctx.ellipse(fx, fy - 4 * S, 11 * S, 6 * S, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Body: grumpy mushroom cap (dome from ground to the collision top)
    ctx.fillStyle = '#8a4b1f';
    ctx.strokeStyle = '#3b2314';
    ctx.lineWidth = 3 * S;
    ctx.beginPath();
    ctx.moveTo(-o.r, 0);
    ctx.quadraticCurveTo(-o.r, -h, 0, -h);
    ctx.quadraticCurveTo(o.r, -h, o.r, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Cap spots
    ctx.fillStyle = '#6b3512';
    ctx.beginPath();
    ctx.ellipse(-o.r * 0.45, -h * 0.62, o.r * 0.18, h * 0.1, -0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(o.r * 0.5, -h * 0.55, o.r * 0.15, h * 0.09, 0.4, 0, Math.PI * 2);
    ctx.fill();
    // Face: lighter muzzle
    ctx.fillStyle = '#e8b877';
    ctx.beginPath();
    ctx.ellipse(0, -h * 0.28, o.r * 0.62, h * 0.26, 0, 0, Math.PI * 2);
    ctx.fill();
    if (o.stomped) {
      // X eyes
      ctx.strokeStyle = '#3b2314';
      ctx.lineWidth = 3 * S;
      for (const side of [-1, 1]) {
        const ex = side * o.r * 0.28;
        const ey = -h * 0.34;
        ctx.beginPath();
        ctx.moveTo(ex - 5 * S, ey - 5 * S);
        ctx.lineTo(ex + 5 * S, ey + 5 * S);
        ctx.moveTo(ex + 5 * S, ey - 5 * S);
        ctx.lineTo(ex - 5 * S, ey + 5 * S);
        ctx.stroke();
      }
    } else {
      // Angry eyes looking at the player
      ctx.fillStyle = '#ffffff';
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(side * o.r * 0.28, -h * 0.36, 7 * S, 8 * S, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#222222';
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.arc(side * o.r * 0.28 - 2 * S, -h * 0.35, 3.2 * S, 0, Math.PI * 2);
        ctx.fill();
      }
      // Angry eyebrows and a frown
      ctx.strokeStyle = '#3b2314';
      ctx.lineWidth = 3.5 * S;
      ctx.beginPath();
      ctx.moveTo(-o.r * 0.48, -h * 0.54);
      ctx.lineTo(-o.r * 0.12, -h * 0.45);
      ctx.moveTo(o.r * 0.48, -h * 0.54);
      ctx.lineTo(o.r * 0.12, -h * 0.45);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -h * 0.08, o.r * 0.22, 1.15 * Math.PI, 1.85 * Math.PI);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawAvatar() {
    const ctx = this.ctx;
    const S = this.S;
    const a = this.avatar;
    const x = a.x;
    const feetY = a.y;
    const airH = Math.max(0, this.groundY - feetY);
    const airborne = !a.onGround;
    const bodyW = 64 * S;
    const bodyH = 74 * S;
    const headR = 30 * S;
    const running = a.onGround;

    const RED = '#e52521';
    const BLUE = '#2a4bd7';
    const SKIN = '#ffbf69';

    // Shadow
    ctx.save();
    ctx.globalAlpha = Math.max(0.08, 0.28 - airH / (900 * S));
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.ellipse(x, this.groundY + 8 * S, bodyW * 0.55, 10 * S, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const bob = running ? Math.sin(this.runPhase * 2) * 2.5 * S : 0;
    // Body sits high enough that the running legs stay visible below it.
    const bodyCY = feetY - bodyH * 0.7 + bob;

    // Legs (blue overalls) with brown shoes: running cycle on the ground,
    // tucked in the air
    const feet = [];
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 10 * S;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < 2; i++) {
      const hipX = x + (i === 0 ? -12 : 12) * S;
      const hipY = feetY - bodyH * 0.35 + bob;
      let footX;
      let footY;
      if (running) {
        const ph = this.runPhase + i * Math.PI;
        footX = x + Math.sin(ph) * 17 * S;
        footY = feetY - Math.max(0, Math.cos(ph)) * 13 * S;
      } else {
        footX = x + (i === 0 ? -1 : 1) * (18 + 12) * S;
        footY = feetY - 12 * S;
      }
      const kneeX = (hipX + footX) / 2 + (running ? Math.sin(this.runPhase + i * Math.PI) * 5 * S : 4 * S);
      const kneeY = (hipY + footY) / 2;
      ctx.beginPath();
      ctx.moveTo(hipX, hipY);
      ctx.lineTo(kneeX, kneeY);
      ctx.lineTo(footX, footY);
      ctx.stroke();
      feet.push([footX, footY]);
    }
    ctx.fillStyle = '#6b3f1d';
    for (const [footX, footY] of feet) {
      ctx.beginPath();
      ctx.ellipse(footX + 3 * S, footY + 2 * S, 10 * S, 5.5 * S, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Body: red shirt, blue overalls with straps and yellow buttons
    ctx.fillStyle = RED;
    ctx.beginPath();
    ctx.ellipse(x, bodyCY, bodyW / 2, bodyH / 2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 6 * S;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(x + side * 16 * S, bodyCY - 30 * S);
      ctx.lineTo(x + side * 12 * S, bodyCY + 4 * S);
      ctx.stroke();
    }
    ctx.fillStyle = BLUE;
    ctx.beginPath();
    ctx.ellipse(x, bodyCY + 12 * S, bodyW * 0.31, bodyH * 0.22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffd54a';
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(x + side * 12 * S, bodyCY + 4 * S, 3.5 * S, 0, Math.PI * 2);
      ctx.fill();
    }

    // Arms: red sleeves with skin hands; swing opposite to the legs while
    // running, up when airborne
    ctx.strokeStyle = RED;
    ctx.lineWidth = 9 * S;
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const shoulderX = x + side * bodyW * 0.45;
      const shoulderY = bodyCY;
      let handX;
      let handY;
      if (running) {
        const ph = this.runPhase + (i === 0 ? Math.PI : 0);
        handX = shoulderX + side * bodyW * 0.3 + Math.sin(ph) * 10 * S;
        handY = shoulderY + 18 * S + Math.cos(ph) * 8 * S;
      } else {
        handX = shoulderX + side * bodyW * 0.3;
        handY = shoulderY + 18 * S - 22 * S;
      }
      ctx.beginPath();
      ctx.moveTo(shoulderX, shoulderY);
      ctx.lineTo(handX, handY);
      ctx.stroke();
      ctx.fillStyle = SKIN;
      ctx.beginPath();
      ctx.arc(handX, handY, 5.5 * S, 0, Math.PI * 2);
      ctx.fill();
    }

    // Head
    const headCY = bodyCY - bodyH * 0.5 - headR * 0.75;
    // Sideburns peeking out behind the face
    ctx.fillStyle = '#5a3a1a';
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(x + side * headR * 0.92, headCY + 6 * S, 5 * S, 9 * S, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = SKIN;
    ctx.beginPath();
    ctx.arc(x, headCY, headR, 0, Math.PI * 2);
    ctx.fill();
    // Red cap: dome, brim pointing right, white emblem with a G
    ctx.fillStyle = RED;
    ctx.beginPath();
    ctx.arc(x - 2 * S, headCY - 7 * S, headR * 1.04, Math.PI, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(x + headR * 0.72, headCY - 10 * S, headR * 0.62, 4.5 * S, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x + 4 * S, headCY - 20 * S, 7.5 * S, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = RED;
    ctx.font = `bold ${10 * S}px "Comic Sans MS", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('G', x + 4 * S, headCY - 19 * S);
    // Nose and mustache
    ctx.fillStyle = '#f5a85c';
    ctx.beginPath();
    ctx.arc(x + 18 * S, headCY + 12 * S, 5.5 * S, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#3b2314';
    ctx.beginPath();
    ctx.ellipse(x + 8 * S, headCY + 16 * S, 8 * S, 3.5 * S, 0, 0, Math.PI * 2);
    ctx.ellipse(x + 19 * S, headCY + 16 * S, 6 * S, 3 * S, 0, 0, Math.PI * 2);
    ctx.fill();
    // Eyes looking right, toward the coming features
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x - 8 * S, headCY + 3 * S, 7.5 * S, 0, Math.PI * 2);
    ctx.arc(x + 10 * S, headCY + 3 * S, 7.5 * S, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#222222';
    ctx.beginPath();
    ctx.arc(x - 5 * S, headCY + 3 * S, 3.2 * S, 0, Math.PI * 2);
    ctx.arc(x + 13 * S, headCY + 3 * S, 3.2 * S, 0, Math.PI * 2);
    ctx.fill();
    // Smile
    ctx.strokeStyle = '#222222';
    ctx.lineWidth = 2.5 * S;
    ctx.beginPath();
    ctx.arc(x + 8 * S, headCY + 19 * S, 7 * S, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
  }

  drawSkeleton() {
    if (!this.tracker || !this.tracker.lastResult) return;
    drawSkeletonOverlay(this.ctx, this.tracker.lastResult.landmarks[0], this.rect, this.S);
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

  drawHud() {
    if (this.state !== 'playing' && this.state !== 'gameover') return;
    const S = this.S;
    this.drawText('Score: ' + this.score, 24, 40 * S, 36 * S, '#ffffff', 'left');
    if (this.level) {
      // Level indicator with a progress bar toward the finish line
      const label = 'Level ' + (this.levelIndex + 1) + '/' + this.levels.length + ' - ' + this.level.name;
      this.drawText(label, this.W / 2, 34 * S, 28 * S, '#ffffff', 'center');
      const pw = 260 * S;
      const px0 = this.W / 2 - pw / 2;
      const py = 54 * S;
      const prog = Math.max(0, Math.min(1,
        (this.levelDistance + this.avatar.x / S) / (this.level.length * PX_PER_M)));
      this.ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
      this.ctx.fillRect(px0, py, pw, 8 * S);
      this.ctx.fillStyle = '#9bf0e7';
      this.ctx.fillRect(px0, py, pw * prog, 8 * S);
    }
    // Coin counter with a mini coin icon
    const cx = 24 + 190 * S;
    const cy = 40 * S;
    drawMiniCoin(this.ctx, cx, cy, 13 * S);
    this.drawText('x ' + this.coinsCollected, cx + 22 * S, cy, 30 * S, '#ffd54a', 'left');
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
      if (this.levelClearT > 0) {
        this.drawPanel(cx, cy - 160 * S, 640 * S, 130 * S);
        this.drawText(this.message, cx, cy - 160 * S, 42 * S, '#ffe66d');
      } else if (this.poseLostT > POSE_LOST_GRACE) {
        this.drawPanel(cx, cy - 170 * S, 620 * S, 120 * S);
        this.drawText('I cannot see you!', cx, cy - 195 * S, 34 * S, '#ff8fa3');
        this.drawText('Step back into view.', cx, cy - 148 * S, 26 * S);
      } else if (this.messageT > 0) {
        this.drawText(this.message || 'Run! Jump the holes and stomp the grumps - grab the coins!', cx, cy - 210 * S, 38 * S, '#ffe66d');
      }
      return;
    }

    if (this.state === 'gameover') {
      this.drawPanel(cx, cy, 560 * S, 270 * S);
      this.drawText('Good try!', cx, cy - 85 * S, 48 * S, '#ffe66d');
      this.drawText('Score: ' + this.score + '  Coins: ' + this.coinsCollected, cx, cy - 25 * S, 32 * S);
      this.drawText('Press R to try this level again', cx, cy + 35 * S, 28 * S, '#9bf0e7');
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

// ---------- levels.yaml loading ----------

const FEATURE_TYPES = new Set(['coins', 'coins-air', 'platform', 'hole', 'enemy']);

// Validate and normalize the parsed levels.yaml document. Throws on
// structural errors (the caller then falls back to FALLBACK_LEVELS);
// individual bad features are skipped with a console warning.
function validateLevels(doc) {
  const raw = doc && doc.levels;
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error('levels.yaml: "levels" must be a non-empty list');
  }
  return raw.map((lv, i) => {
    if (!lv || typeof lv !== 'object') {
      throw new Error('levels.yaml: level ' + (i + 1) + ' is not a mapping');
    }
    const length = Number(lv.length);
    if (!isFinite(length) || length <= 0) {
      throw new Error('levels.yaml: level ' + (i + 1) + ' needs a positive "length"');
    }
    const speed = Number(lv.speed);
    const features = [];
    for (const f of Array.isArray(lv.features) ? lv.features : []) {
      if (!f || typeof f !== 'object') continue;
      let type = String(f.type || '');
      if (type === 'spikes' || type === 'pipe') type = 'enemy'; // legacy names
      if (!FEATURE_TYPES.has(type)) {
        console.warn('levels.yaml: unknown feature type "' + type + '" in level ' + (i + 1) + ' - skipped');
        continue;
      }
      const at = Number(f.at);
      if (!isFinite(at) || at < 0) {
        console.warn('levels.yaml: feature with invalid "at" in level ' + (i + 1) + ' - skipped');
        continue;
      }
      features.push({
        at,
        type,
        count: f.count !== undefined ? Math.max(1, Math.round(Number(f.count) || 1)) : undefined,
        width: f.width !== undefined ? Number(f.width) : undefined,
        height: f.height !== undefined ? Number(f.height) : undefined,
        coins: f.coins !== undefined ? Boolean(f.coins) : undefined,
      });
    }
    features.sort((a, b) => a.at - b.at);
    return {
      name: String(lv.name || 'Level ' + (i + 1)),
      speed: isFinite(speed) && speed > 0 ? speed : DEFAULT_SPEED,
      length,
      features,
    };
  });
}

// Built-in default used when levels.yaml cannot be loaded (e.g. file://).
const FALLBACK_LEVELS = [
  {
    name: 'Meadow',
    speed: 200,
    length: 50,
    features: [
      { at: 6, type: 'coins', count: 3 },
      { at: 12, type: 'platform', width: 1.6, height: 0.7, coins: true, count: 2 },
      { at: 20, type: 'coins-air', count: 3 },
      { at: 27, type: 'hole', width: 0.8, coins: true, count: 3 },
      { at: 34, type: 'coins', count: 2 },
      { at: 40, type: 'platform', width: 1.8, height: 0.9, coins: true },
      { at: 46, type: 'coins-air', count: 2 },
    ],
  },
];

// Mini coin icon for the HUD (module-level helper to keep drawHud readable).
function drawMiniCoin(ctx, x, y, r) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = '#ffd54a';
  ctx.strokeStyle = '#e65100';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#ffecb3';
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.55, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// Tiny WebAudio synth for sound effects - no audio files needed.
// The context must be unlocked from a user gesture (button click, key press).

let ctx = null;
let master = null;
let muted = false;
try {
  muted = localStorage.getItem('primos-muted') === '1';
} catch (e) { /* storage unavailable */ }

export function unlock() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = muted ? 0 : 1;
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
}

export function toggleMute() {
  muted = !muted;
  try {
    localStorage.setItem('primos-muted', muted ? '1' : '0');
  } catch (e) { /* storage unavailable */ }
  if (master) master.gain.value = muted ? 0 : 1;
  return muted;
}

export function isMuted() {
  return muted;
}

function tone(freq, duration, type = 'sine', volume = 0.15, slideTo = null, delay = 0) {
  if (!ctx || ctx.state !== 'running' || muted) return;
  const t0 = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slideTo) {
    osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + duration);
  }
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(gain).connect(master);
  osc.start(t0);
  osc.stop(t0 + duration + 0.05);
}

// Bright bubbly blip with a random pitch, plus a soft harmonic.
export function pop() {
  const f = 500 + Math.random() * 500;
  tone(f, 0.09, 'sine', 0.25, f * 2.2);
  tone(f * 1.5, 0.06, 'triangle', 0.1, f * 2.5, 0.02);
}

// Rising "boing" for the jump action.
export function jump() {
  tone(220, 0.18, 'triangle', 0.18, 880);
  tone(440, 0.12, 'sine', 0.08, 1320, 0.03);
}

// Soft thud when the character touches the floor.
export function land() {
  tone(140, 0.09, 'sine', 0.18, 60);
}

// Bright two-note coin pickup.
export function coin() {
  tone(988, 0.07, 'triangle', 0.14);
  tone(1319, 0.14, 'triangle', 0.14, null, 0.07);
}

export function hit() {
  tone(200, 0.25, 'sawtooth', 0.12, 50);
}

// Descending "wah wah waaah" for losing a life.
export function sad() {
  tone(392, 0.22, 'triangle', 0.16, 330, 0);
  tone(330, 0.22, 'triangle', 0.16, 262, 0.2);
  tone(262, 0.5, 'triangle', 0.18, 165, 0.4);
}

// Gentle two-note "not quite" for a wrong answer (soft, not scary).
export function oops() {
  tone(330, 0.16, 'sine', 0.12, 294, 0);
  tone(262, 0.3, 'sine', 0.12, 220, 0.16);
}

export function success() {
  [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.15, 'triangle', 0.16, null, i * 0.1));
}

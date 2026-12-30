// App controller: menu, screen switching, camera startup, global keys.

import './diag.js'; // diagnostics ring buffer + L-key log download
import { log } from './diag.js';
import { startCamera } from './camera.js';
import { ClearGame } from './games/clear.js';
import { JumpGame } from './games/jump.js';
import { DodgeGame } from './games/dodge.js';
import { NumbersGame } from './games/numbers.js';
import { SubitiseGame } from './games/subitise.js';
import * as audio from './audio.js';

const video = document.getElementById('webcam');
const canvas = document.getElementById('game-canvas');
const screens = {
  menu: document.getElementById('screen-menu'),
  game: document.getElementById('screen-game'),
  error: document.getElementById('screen-error'),
};

let currentGame = null;
let launching = false;

function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    el.classList.toggle('hidden', key !== name);
  }
}

function showError(message) {
  document.getElementById('error-text').textContent = message;
  showScreen('error');
}

// The canvas fills the whole window; the internal resolution is capped
// to keep rendering cheap on large or high-DPI screens.
function fitCanvasToWindow() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const scale = Math.min(1, 1920 / w);
  canvas.width = Math.max(2, Math.round(w * scale));
  canvas.height = Math.max(2, Math.round(h * scale));
}

async function launch(GameClass) {
  // One launch at a time: rapid clicks (kids mash buttons, and the menu
  // stays clickable while the camera permission prompt is up) must not
  // stack concurrent camera startups - two launches racing on the same
  // video element produced a spurious "could not access the camera"
  // error and could leak a running game loop.
  if (launching) return;
  launching = true;
  try {
    audio.unlock();
    try {
      await startCamera(video);
    } catch (e) {
      showError(
        'Could not access the camera: ' + e.message +
        ' Make sure a webcam is connected and press "Allow" when the browser asks.'
      );
      return;
    }
    fitCanvasToWindow();
    showScreen('game');
    if (currentGame) currentGame.stop(); // never leak a running game
    currentGame = new GameClass({ video, canvas, onExit: exitToMenu });
    currentGame.start();
  } finally {
    launching = false;
  }
}

function exitToMenu() {
  if (currentGame) {
    currentGame.stop();
    currentGame = null;
  }
  showScreen('menu');
}

document.getElementById('btn-clear').addEventListener('click', () => launch(ClearGame));
document.getElementById('btn-jump').addEventListener('click', () => launch(JumpGame));
document.getElementById('btn-dodge').addEventListener('click', () => launch(DodgeGame));
document.getElementById('btn-numbers').addEventListener('click', () => launch(NumbersGame));
document.getElementById('btn-subitise').addEventListener('click', () => launch(SubitiseGame));
document.getElementById('btn-menu').addEventListener('click', exitToMenu);
document.getElementById('btn-error-back').addEventListener('click', () => showScreen('menu'));

document.getElementById('btn-fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    document.documentElement.requestFullscreen().catch(() => {});
  }
});

window.addEventListener('keydown', (e) => {
  // In browser fullscreen, Esc exits fullscreen first; only a second
  // press (now outside fullscreen) leaves the game.
  if (e.key === 'Escape' && currentGame && !document.fullscreenElement) exitToMenu();
});

// Browsers suspend audio until a user gesture; unlock on any interaction.
document.addEventListener('pointerdown', () => audio.unlock());
document.addEventListener('keydown', () => audio.unlock());

window.addEventListener('keydown', (e) => {
  if (e.key === 'm' || e.key === 'M') {
    log('mute', { muted: audio.toggleMute() });
  }
});

window.addEventListener('resize', () => {
  fitCanvasToWindow();
  if (currentGame && currentGame.onResize) {
    currentGame.onResize(canvas.width, canvas.height);
  }
});

// Debug handle for automated tests (harmless during normal play).
window.__primosgame = {
  get game() {
    return currentGame;
  },
};

// Autostart for testing: index.html?game=clear|jump|dodge|numbers|subitise
const auto = new URLSearchParams(location.search).get('game');
if (auto === 'clear') launch(ClearGame);
else if (auto === 'jump') launch(JumpGame);
else if (auto === 'dodge') launch(DodgeGame);
else if (auto === 'numbers') launch(NumbersGame);
else if (auto === 'subitise') launch(SubitiseGame);

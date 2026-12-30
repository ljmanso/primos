// Lightweight diagnostics: a ring buffer of telemetry samples and events,
// downloadable as JSON for offline parsing. Press L anywhere in the game
// to download the log, or call window.__primosdiag.dump() in the console.

const CAPACITY = 20000;
const entries = [];
let seq = 0;

export function log(type, data = {}) {
  entries.push({ seq: seq++, t: Math.round(performance.now()), type, ...data });
  if (entries.length > CAPACITY) entries.shift();
}

export function dump() {
  return entries.slice();
}

export function clear() {
  entries.length = 0;
}

export function download(filename = 'primos-log.json') {
  const blob = new Blob([JSON.stringify(dump())], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

window.__primosdiag = { dump, download, clear };
window.addEventListener('keydown', (e) => {
  if (e.key === 'l' || e.key === 'L') download();
});

// Shared webcam handling. The stream stays alive for the whole session so
// switching between games does not re-ask for camera permission.

let stream = null;
let streamPromise = null;

export async function startCamera(video) {
  // A stream whose tracks have ended (webcam unplugged, permission
  // revoked) is dead weight: drop it so this call re-acquires a fresh one.
  if (stream && !stream.active) {
    stream = null;
    streamPromise = null;
  }
  if (!stream) {
    // Cache the in-flight request as well, so concurrent callers share one
    // getUserMedia instead of racing two streams onto the same video element.
    if (!streamPromise) {
      streamPromise = navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      // Allow retry after a failure (denied permission, no webcam).
      streamPromise.catch(() => {
        streamPromise = null;
      });
    }
    stream = await streamPromise;
  }
  if (video.srcObject !== stream) {
    video.srcObject = stream;
  }
  if (video.paused) {
    await video.play();
  }
}

// Rect that fits the whole video inside the canvas, preserving aspect
// ratio (letterboxed). Seeing the player's whole body matters more than
// filling every pixel, so we contain rather than cover.
export function computeContainRect(vw, vh, cw, ch) {
  const scale = Math.min(cw / vw, ch / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

// Draws the video mirrored (like a mirror), which is what kids expect.
export function drawVideoMirrored(ctx, video, rect) {
  ctx.save();
  ctx.translate(rect.x + rect.w, rect.y);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, rect.w, rect.h);
  ctx.restore();
}

// Maps a normalized pose landmark (image coordinates) to mirrored canvas pixels.
export function landmarkToCanvas(lm, rect) {
  return { x: rect.x + (1 - lm.x) * rect.w, y: rect.y + lm.y * rect.h };
}

# Primos

Webcam-controlled minigames for kids. Everything runs in the browser:
the camera video is processed on this computer only, never uploaded,
and the game works fully offline.

## Run it

```bash
./play.sh          # serves the game on http://localhost:8000
# or manually:
python3 -m http.server 8000
```

Then open <http://localhost:8000> in Chrome, Edge or Firefox and press
**Allow** when the browser asks for the camera.

The local server is needed because browsers only allow camera access on
`localhost` or HTTPS pages - double-clicking `index.html` will not work.

## The games

- **Bubble Pop** - touch the bubbles with your hands. Hand sprites are
  imprinted on the player's hands, oriented along the forearm
  (elbow to wrist) and sized from the hand itself (wrist to fingers),
  so they match the player's arm on screen at any distance from the
  camera. Three skins are available: **Hulk**, **Wolverine** and
  **Robot** - press `H` in game to cycle, set the `HAND_SKIN` constant
  in `js/games/clear.js`, or use `?skin=wolverine` in the URL.
  Hand positions come from MediaPipe Pose landmarks (wrists and hands);
  moving other body parts does nothing. Fast hand sweeps still pop the
  bubbles they pass through. Each cleared wave adds more bubbles.
- **Jump Jump** - a side-scrolling runner with a Super Mario style
  look: a plumber character with a red cap and blue overalls, brick-block
  platforms, block-pattern ground and grumpy mushroom enemies ("grumps").
  The character runs in place with animated legs while the world scrolls
  by: jump over **holes** (falling in costs a heart, then you bounce out)
  and **grumps** - jump clean over them, or land on a grump's head to
  **stomp** it (defeated with a squash animation, points and a small
  bounce; touching one from the side costs a heart) -, jump **on top of
  platforms** (hitting the side costs a heart but boosts you up; running
  off the back end drops you safely to the floor), and grab **coins** -
  on the floor, in the air (jump for them; they sit in the jump-arc band
  so a well-timed jump collects the whole group), and on top of platforms.
  Losing a life plays a sad sound and
  briefly pauses the world with an "Ouch!" message and a red flash, so
  it is clear a life was lost. Levels are **hand-authored in
  `levels.yaml`** (see below): each level is a fixed sequence of features
  at authored distances with its own scroll speed, ending at a checkered
  finish line; reaching it advances to the next level (hearts refill),
  and after the last level the game loops back to the first. Jumping is a
  **discrete action**: a fast upward hip
  movement (velocity-gated, against the dynamically calibrated baseline)
  triggers one fixed ballistic arc - the character always returns to the
  floor, no matter how long the player stays up. Slow moves never
  trigger a jump. The ground baseline calibrates dynamically from a
  sliding 2-second window of hip height sampled while grounded, so moving
  around the room is tracked continuously. Side-stepping is detected from
  hip landmarks.
- **Dodge!** - a pseudo-3D three-lane runner (no camera feed, just the
  3D scenario). The character runs toward the horizon; step side to side
  to change lanes and dodge **high bars** (jumping into them costs a
  heart), and jump over **low rocks** (or dodge them by changing lanes).
  Stages cycle through themed scenarios - Extremaduran **dehesa**,
  **snow**, **volcano** and **park** - every 15 points, with the speed
  and obstacle gaps tightening as the score grows. Lane control uses the
  hip position against a center that adapts at two rates (fast in the
  middle lane, slow while a lane is held), so kids can move around the
  room: a held lean keeps the lane for many seconds and walking to a new
  spot self-corrects within a few seconds. Jumping uses the same discrete
  action recognition as Jump Jump.
- **Find 6 & 7** - many digits appear on screen, among them a single
  **6** and a single **7**. Point one hand at the 6 and the other at the
  7 at the same time and hold for a moment to solve the round (a dashed
  ring hints when one target is pointed, a filling ring shows joint
  progress). The camera feed is not shown - only a cartoon depiction of
  the character built from the pose landmarks, so the kid sees their own
  hands. The digits draw in front of the character, slightly transparent
  (`NUMBER_ALPHA`), so the character stays visible through them. Stages
  get harder: more digits, a smaller 6/7, and target colors
  that blend into the background (dehesa, snow, volcano, park themes).
- **How Many?** (subitising) - modeled on a classic subitising trainer.
  A get-ready cue in words ("Ready... Steady... Look!" - no digits, so
  no numbers appear just before answering), then N shapes flash on
  screen for a few seconds in a random arrangement (line, dice pips,
  ring, two groups, five/ten frame, random scatter), then vanish with a
  chime. A dedicated **number selection screen** appears with big digit
  buttons: the child points **both hands** at the answer and holds for a
  moment (a ring fills around the button) to confirm - one hand alone
  never selects, so a resting hand cannot answer unwillingly (a dashed
  hint ring shows when only one hand is on a button). Correct answers earn a
  star and confetti; wrong answers gently reveal the objects again with
  count-along numbers ("It was 5!"). Stages advance every 4 stars: more
  objects (1-3 up to 1-10), shorter flashes, trickier arrangements
  (scatter is hardest) and smaller shapes. The camera feed is not shown;
  hand cursors appear **only during the answer phase** (while watching,
  no hands are drawn). The skeleton is only required for
  **answering**: the cue, the flash and the feedback play out even if
  the pose is not visible (the game also auto-starts after a short
  get-ready wait), and only the answer phase waits for hands - showing
  "I cannot see your hands!" until they return. Hand detection for
  answering is deliberately strict (high visibility, in-frame wrist,
  fingertip on the button, two distinct wrists) so that phantom limbs
  the pose model sometimes reports cannot answer for the child.

Keys: `Esc` = menu, `R` = restart (after a game over in Jump Jump and
Dodge!) or skip the round (Find 6 & 7, How Many?), `S` = show the pose
skeleton overlay (Bubble Pop and Jump Jump, useful for checking
tracking), `H` = cycle hand skin (Hulk / Wolverine / Robot, Bubble Pop),
`L` = download the diagnostics log (JSON), `M` = mute/unmute sound
(persisted).

Sound effects (bubble pops, jump boing, landing thud, coin chime, a sad
"wah wah" when a life is lost, hits, wave fanfares) are synthesized with
WebAudio - no audio files. Browsers
require a user gesture before audio can play; the game unlocks audio on
the first click or key press.

The game fills the whole window. The camera image is shown as large as
possible while keeping your whole body visible (dark bars appear on very
wide or tall windows). Use the **Fullscreen** button (bottom right) to
hide the browser UI as well. Resizing the window mid-game is handled
live.

## Tips for best tracking

- Good, even lighting; a plain background behind the player helps.
- For Jump Jump, stand 2-3 meters from the camera with your whole body
  in frame.
- Chrome or Edge give the best pose-tracking performance.

## Tuning for your kid

The constants at the top of each game file are meant to be adjusted:

- `js/games/clear.js`: `HAND_RADIUS` (bigger = easier to pop),
  `SPAWN_CLEARANCE`, `WAVE_DELAY`, `FIST_HAND_SCALE` (sprite size vs
  hand length), `FIST_SMOOTHING`, `EFFECTOR_OFFSET` (sprite distance
  past the wrist, as a fraction of forearm length), `HAND_SKIN`
  (default sprite).
- `js/games/jump.js`: `BASELINE_WINDOW` (seconds of grounded hip history
  for the dynamic baseline), `JUMP_TORSO_FRACTION` (lower = smaller
  jumps count), `JUMP_MIN_VELOCITY` (action gate: how fast the hips must
  rise to count as a jump), `GRAVITY` / `JUMP_IMPULSE` (jump arc),
  `MAX_JUMP_DURATION` (force-land timeout for stuck jump states),
  `HIT_PAUSE` (seconds the world freezes after losing a life),
  `LEVEL_CLEAR_PAUSE` (seconds the level-complete banner freezes the
  world), `INVULN_TIME` (mercy seconds after a mistake), `START_HEARTS`.
  Level design (speeds, lengths, feature sequences) lives in
  **`levels.yaml`** - see the next section.
- `js/games/dodge.js`: `LANE_DEADZONE` / `LANE_RELEASE` (lean thresholds
  for leaving/returning to the center lane), `X_CENTER_TAU_FAST` /
  `X_CENTER_TAU_SLOW` (lane center adaptation rates), `WORLD_SPEED_START`
  / `WORLD_SPEED_MAX`, `SPAWN_GAP_START` / `SPAWN_GAP_MIN`,
  `STAGE_SCORE` (points per stage), `LOW_H` / `HIGH_BOTTOM` (obstacle
  heights), `GRAVITY` / `JUMP_IMPULSE` (hop arc), `START_HEARTS`.
- `js/games/numbers.js`: `DWELL_TIME` (seconds both targets must be
  pointed at), `ROUNDS_PER_STAGE`, `MAX_STAGE`, `HAND_SLACK` (hover
  radius slack), `NUMBER_ALPHA` (digit opacity in front of the
  character), and the per-stage difficulty curve inside `newRound()`
  (digit count, sizes, color blend).
- `js/games/subitise.js`: `CUE_TIME`, `DWELL_TIME` (seconds pointing at
  a digit to confirm), `HAND_SLACK`, `HAND_MIN_VISIBILITY` /
  `MIN_HAND_SEP` (anti-phantom-hand strictness for answering),
  `FEEDBACK_CORRECT` /
  `FEEDBACK_WRONG`, `STARS_PER_STAGE`, and the `STAGES` presets (number
  range, flash seconds, object size, arrangements, shapes).

## Jump Jump levels (`levels.yaml`)

Jump Jump loads its **43 levels** from `levels.yaml` in the project root
at startup (edit the file and reload the page). The difficulty ramps
smoothly across them: scroll speed rises from 200 to ~310 px/s, levels
get longer (50 to 75 m), feature gaps tighten and holes widen. Worlds:
Meadow (1), Farm (2), Forest (3), Mountain (4), Dehesa (5-9),
River (10-14), Cave (15-19), Desert (20-24), Volcano (25-29),
Snow (30-34), Castle (35-39), Sky (40-43).

**Grace rule:** in every level the first hazard (hole, enemy or
platform) reaches the player no earlier than ~4 seconds into the level,
so no jump is ever required during the first 3 seconds - players get
time to look before jumping. Only coins and air coins (optional jumps)
appear before that point. Dodge! has the same guarantee: its first
obstacle reaches the player after ~6.5 seconds, and every obstacle
occupies a single lane, so a side step always avoids it - no jump is
ever required there either. Bubble Pop, Find 6 & 7 and How Many? use
hands and pointing only, with no jump mechanics at all.

If the file is missing or invalid, the game falls back to a built-in
default level so it always stays playable. The file is documented at
the top; in short:

```yaml
levels:
  - name: Meadow        # shown in the HUD
    speed: 200          # scroll speed, px/s at 720p (constant per level)
    length: 50          # meters; the checkered finish line is here
    features:
      - at: 6           # meters from the level start
        type: coins     # coins | coins-air | platform | hole | enemy
        count: 3
      - at: 12
        type: platform
        width: 1.6      # meters
        height: 0.7
        coins: true     # coins on top
      - at: 20
        type: enemy     # a grump: jump over it or stomp it from above
```

- 1 meter = 100 px at 720p. A jump lasts 1.0 s and covers
  `speed x 1.0 s` of ground (2.0 m at speed 200), so holes up to ~1.2 m
  are comfortable; leave 3-5 m between hazards.
- `coins-air` and hole bonus coins sit in the jump-arc band, so a
  well-timed jump collects the whole group.
- Difficulty progresses from level to level (author higher speeds and
  tighter spacing in later levels); the speed is constant within a level.
- The YAML parser is vendored in `vendor/yaml/` (MIT license included),
  so the game stays fully offline.

## Sharing with others

Because the game is 100% client-side, you can upload this whole folder
to any static host (GitHub Pages, Netlify, itch.io, ...) and others can
play it from a link - HTTPS there gives them camera access automatically.
No server code, no installs, no accounts.

## Diagnostics logging

The game records telemetry (10 Hz) and events in a ring buffer:
jumps, landings, touchdowns (on ground or platform), forced landings
(jump state stuck too long), hole falls, platform bonks, enemy hits and
stomps, coin pickups, level loads/clears/advances, lane changes,
obstacle passes/hits (Dodge!), round solves and stage advances
(Find 6 & 7), pose loss/return, recalibrations, and pose-detection
errors.

- Press **L** anywhere to download the log as JSON, or run
  `window.__primosdiag.dump()` in the browser console.
- Each telemetry sample includes: hip height, baseline, jump threshold,
  rise, jump state, avatar height vs ground, pose-loss timer, baseline
  history length, detection error count, and age of the last successful
  pose detection.

Send the JSON file for parsing - it shows exactly why the avatar might
stay airborne (stale baseline, stuck jump state, pose loss, or detection
failures).

## Project structure

```
index.html            menu and screens
levels.yaml           Jump Jump hand-authored levels (edit me!)
css/style.css         styling
js/main.js            menu, screen switching, camera startup
js/camera.js          webcam stream + mirrored drawing helpers
js/pose.js            MediaPipe Pose wrapper (landmarks, hand points,
                      skeleton overlay, adaptive detection rate)
js/audio.js           WebAudio sound effects (no audio files)
js/diag.js            diagnostics ring buffer + log download (L key)
js/games/clear.js     Bubble Pop
js/games/jump.js      Jump Jump
js/games/dodge.js     Dodge! (pseudo-3D lane runner)
js/games/numbers.js   Find 6 & 7 (pointing game)
js/games/subitise.js  How Many? (subitising flash game)
vendor/mediapipe/     pose model + wasm (~24 MB, for offline use)
vendor/yaml/          YAML parser for levels.yaml (MIT, offline)
```

## Debug hooks (used by the automated tests)

- `index.html?game=clear|jump|dodge|numbers|subitise` - autostart a game
- `window.__PRIMOS_FAKE_LM = [33 landmarks]` - inject a fake pose (all games)
- `window.__primosgame.game` - the current game instance
- Jump Jump feature control: `game.debugNextFeature`
  (`'hole'|'platform'|'coins-floor'|'coins-air'|'enemy'`),
  `game.debugFeatureParams` (`{w, h}` overrides), `game.debugNoBonusCoins`,
  `game.debugNoSpawns` (disable authored level features),
  `game.debugNoLevelClear` (disable the level-complete flow), or spawn
  directly with `game.spawnLevelFeature({type: ...}, x)`;
  `game.levels`, `game.levelIndex`, `game.loadLevel(i)`
- Dodge! obstacle control: `game.debugNextObstacle`
  (`{type: 'low'|'high', lane: -1|0|1}`), `game.debugNoSpawn`, then
  `game.spawnObstacle()`
- Find 6 & 7: `game.debugStage` (force a stage on the next round),
  `game.numbers` (the current round's digits)
- How Many?: `game.debugForceNumber` (next round's answer),
  `game.debugStage`, `game.debugSkipCue`, `game.phase`, `game.choices`

## Ideas for next versions

- More minigames, levels and a high-score table
- Background music and more sounds
- More stage themes (beach, space, jungle) for Dodge! and Find 6 & 7

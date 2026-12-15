/*
 * Ringfall.
 * SDK-free build: no portal SDK is loaded and nothing here references one.
 * Sound and mute are the game's own, saved in localStorage.
 */
'use strict';

// No portal SDK in this build. These hooks stay as no-ops so the game loop
// reads the same way it always did.
var portal = {
  loading: function () {},
  loaded: function () {},
  gameplayStart: function () {},
  gameplayStop: function () {},
  pause: function () {},
  resume: function () {},
  interstitial: function () {}
};

var TAU = Math.PI * 2;
// Scene light: one distant sun, up and to the left, in screen space.
// The planet overlay below is a linear gradient along this vector (its axis runs
// 1.34R across by 1.44R down from a point 0.05R/0.08R up-left of centre, which
// normalises to this). The moon shades from the same vector, so the two can
// never disagree about where the light is.
var LIGHT_X = -0.681;
var LIGHT_Y = -0.732;
// How far the terminator sits from a body's centre, in radii, along the light.
// Same offset for the planet overlay (0.094R up-left of centre) and the moon.
var LIGHT_TERM = 0.094;
var FLIP_TIME = 0.22;
var START_SPEED = 1.35;
var MAX_SPEED = 3.15;
var RESTART_LOCKOUT_MS = 450;
// Death reveal: the ship breakup plays for this long before the Run over
// card lands (was effectively instant; ~380ms = the old ~180ms + ~200ms).
var DEATH_REVEAL_MS = 380;
// Minimum seconds between gates at spawn speed. With jitter never below
// 1.0 this floors the realized gap at ~0.70s even if speed rises during
// the lookahead — over 3x the 220ms flip (the old floor was 0.54s with a
// 0.92 jitter dip, ~0.50s gate-to-gate and ~0.40s clear after a cluster).
var MIN_GATE_INTERVAL = 0.88;
// A graze only counts when the near miss happens around a lane change: within
// this many seconds either side of a flip. Skimming a rock while staying on
// the same ring is not a graze, however close it looks.
var GRAZE_FLIP_WINDOW = 0.15;
// Seconds of play at which difficulty reaches its maximum (speed, density,
// shrink). The ramp is a clock, not a score: gathering debris never speeds the
// ring up, so the score cannot drag the difficulty along with it.
var RAMP_SECONDS = 44;
var SAVE_KEY = 'ringfall-save-v1';

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
function lerp(a, b, t) { return a + (b - a) * t; }
function smoothstep(t) { var x = clamp(t, 0, 1); return x * x * (3 - 2 * x); }
function formatCount(n) { return Number(n || 0).toLocaleString('en-US'); }

// ---- persisted save (localStorage; falls back to memory if unavailable) ----
var SAVE_VERSION = 2;
var memorySave = { scoreVersion: SAVE_VERSION, bestScore: 0, lastScore: 0, bestStreak: 0, runsPlayed: 0, muted: false };
function loadSave() {
  try {
    var raw = window.localStorage.getItem(SAVE_KEY);
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // Scores from the time-and-multiplier build are not comparable with a
        // debris count, so an old save keeps only its preferences.
        var sameScores = Number(parsed.scoreVersion) === SAVE_VERSION;
        memorySave = {
          scoreVersion: SAVE_VERSION,
          bestScore: sameScores ? (Number(parsed.bestScore) || 0) : 0,
          lastScore: sameScores ? (Number(parsed.lastScore) || 0) : 0,
          bestStreak: sameScores ? (Number(parsed.bestStreak) || 0) : 0,
          runsPlayed: Number(parsed.runsPlayed) || 0,
          muted: !!parsed.muted
        };
      }
    }
  } catch (e) { /* storage unavailable: keep the in-memory save */ }
  return memorySave;
}
function persistSave() {
  try { window.localStorage.setItem(SAVE_KEY, JSON.stringify(memorySave)); } catch (e) { /* ignore */ }
}
loadSave();
function recordRunSave(score, bestStreak) {
  memorySave.bestScore = Math.max(memorySave.bestScore, score);
  memorySave.lastScore = score;
  memorySave.bestStreak = Math.max(memorySave.bestStreak, bestStreak);
  memorySave.runsPlayed += 1;
  persistSave();
}

var container = document.getElementById('playSurface');
var canvas = document.getElementById('gameCanvas');
var hudScoreEl = document.getElementById('hudScore');
var hudSubEl = document.getElementById('hudSub');
var muteBtn = document.getElementById('muteBtn');
var pauseBtn = document.getElementById('pauseBtn');
var restartBtn = document.getElementById('restartBtn');
var readyOverlay = document.getElementById('readyOverlay');
var readyBestEl = document.getElementById('readyBest');
var pausedOverlay = document.getElementById('pausedOverlay');
var pausedScoreEl = document.getElementById('pausedScore');
var pausedBestEl = document.getElementById('pausedBest');
var lostOverlay = document.getElementById('lostOverlay');
var lostScoreEl = document.getElementById('lostScore');
var lostBestEl = document.getElementById('lostBest');
var lostStatsEl = document.getElementById('lostStats');
var bootErrorEl = document.getElementById('bootError');

var ctx = null;
try { ctx = canvas.getContext('2d'); } catch (e) { ctx = null; }
if (!container || !canvas || !ctx) {
  bootErrorEl.style.display = 'flex';
  throw new Error('Ringfall: canvas unavailable');
}

// ---- mutable game state (mirrors the in-app v14 simulation) ----
var disposed = false;
var shakeT = 0;
var shakeMag = 0;
var flashT = 0;
var phase = 'ready';
var phaseUi = 'ready';
var raf = 0;
var lastTime = performance.now();
var accumulator = 0;
var STEP = 1 / 120;

var viewW = 0;
var viewH = 0;
// ---- sprite layer -------------------------------------------------------
// Set USE_SPRITES to false to fall back to the procedural art in one line.
// Any image that fails to load simply keeps that element procedural.
var USE_SPRITES = true;
var SPRITE_FILES = {
  planet: 'sprites/planet.webp',
  ship: 'sprites/rocket.webp',
  rock: 'sprites/meteor.webp',
  cell: 'sprites/cell.webp'
};
// alpha bounding box of each delivered file, as a fraction of its canvas, so
// each sprite can be fitted by its content rather than by its padding
var SPRITE_META = {
  planet: { x: 0, y: 0, w: 1, h: 1 },
  ship: { x: 0.073, y: 0.062, w: 0.854, h: 0.875 },
  rock: { x: 0.083, y: 0.083, w: 0.833, h: 0.833 },
  cell: { x: 0.104, y: 0.047, w: 0.792, h: 0.906 }
};
// ---- player ships -------------------------------------------------------
// Three cosmetic hulls, one per run. Identical handling and identical hitbox:
// only the picture changes. Each file is cut from its black plate and padded
// square to the same footprint, so all three draw at exactly one size.
var SHIP_COUNT = 3;
for (var shi = 0; shi < SHIP_COUNT; shi += 1) {
  SPRITE_FILES['ship' + (shi + 1)] = 'sprites/ship-' + (shi + 1) + '.webp';
  SPRITE_META['ship' + (shi + 1)] = { x: 0, y: 0, w: 1, h: 1 };
}
var shipVariant = 0;
var shipPicked = false;
function shipKey(v) { return 'ship' + (((v || 0) % SHIP_COUNT) + 1); }
function shipReady(v) { return spriteReady(shipKey(v)); }
// a new run never reuses the hull the last one flew
function chooseShip() {
  if (!shipPicked) { shipVariant = (Math.random() * SHIP_COUNT) | 0; shipPicked = true; return; }
  if (SHIP_COUNT < 2) return;
  var next = shipVariant;
  while (next === shipVariant) next = (Math.random() * SHIP_COUNT) | 0;
  shipVariant = next;
}
// ---- debris pickups -----------------------------------------------------
// Salvage on the orbits. The delivered art is drawn on black, so it is
// composited additively: black adds nothing and the cyan glow brightens.
// Every file is pre-cropped to its content and padded square, so its meta
// box is the whole image and each piece fills the same footprint.
// the broken cyan ring is gone from this set: it is the hull of ship three
// now, and two glowing cyan rings on the field at once is the confusion
// these rules exist to prevent
var DEBRIS_KEYS = ['dish', 'cell', 'sensor', 'engine', 'tank', 'thruster', 'nozzle', 'solar'];
DEBRIS_KEYS.forEach(function (key) {
  SPRITE_FILES['debris_' + key] = 'sprites/debris-' + key + '.webp';
  SPRITE_META['debris_' + key] = { x: 0, y: 0, w: 1, h: 1 };
});
var sprites = {};
// wreck pieces are the hull cut into quarters and washed toward steel. The
// wash is baked into an offscreen canvas per quarter, because blending on the
// live canvas would also paint the glow already sitting under the piece.
var chunkCache = {};
function buildChunkCache(key) {
  var img = sprites[key];
  if (!img || !img.width) return;
  for (var i = 0; i < 4; i += 1) {
    var r = shipChunkRect(i);
    var cw = Math.round(r.w * img.width);
    var ch = Math.round(r.h * img.height);
    var cv = document.createElement('canvas');
    cv.width = cw;
    cv.height = ch;
    var c2 = cv.getContext('2d');
    c2.drawImage(img, r.x * img.width, r.y * img.height, cw, ch, 0, 0, cw, ch);
    c2.globalCompositeOperation = 'source-atop';
    c2.fillStyle = 'rgba(126, 168, 190, 0.5)';
    c2.fillRect(0, 0, cw, ch);
    chunkCache[key + '|' + i] = cv;
  }
}
function loadSprites() {
  if (!USE_SPRITES) return;
  Object.keys(SPRITE_FILES).forEach(function (key) {
    var img = new Image();
    img.onload = function () {
      if (img.naturalWidth > 0) {
        sprites[key] = img;
        if (key.indexOf('ship') === 0) buildChunkCache(key);
      }
    };
    img.onerror = function () { delete sprites[key]; };
    img.src = SPRITE_FILES[key];
  });
}
function spriteReady(key) { return USE_SPRITES && !!sprites[key]; }
// draws a sprite centred on (cx, cy) with its content (not its canvas) at the
// requested size; mode picks which axis the size refers to
function drawSprite(key, cx, cy, target, mode) {
  var m = SPRITE_META[key];
  var img = sprites[key];
  var frac = mode === 'height' ? m.h : m.w;
  var span = mode === 'height' ? img.height : img.width;
  var sc = target / (frac * span);
  var w = img.width * sc;
  var h = img.height * sc;
  ctx.drawImage(img, cx - (m.x + m.w / 2) * w, cy - (m.y + m.h / 2) * h, w, h);
}

var bgGradient = null;
var vignetteGradient = null;

// The sky is a fixed field: every star keeps its place and its brightness for
// the whole session, so nothing drifts, parallaxes or twinkles. A small
// minority carries a flare, which is what makes the field read as sky rather
// than as a uniform shimmer.
var stars = [];
for (var si = 0; si < 170; si += 1) {
  var sr = 0.5 + Math.random() * 1.9;
  stars.push({
    x: Math.random() * 2 - 1,
    y: Math.random() * 2 - 1,
    r: sr,
    tw: Math.random() * TAU,
    a: 0.42 + Math.random() * 0.42,
    sp: sr > 1.05 && Math.random() < 0.13
  });
}
// far layer: smaller and dimmer, so the sky reads as depth rather than a wall
var farStars = [];
for (var fsi = 0; fsi < 150; fsi += 1) {
  farStars.push({
    x: Math.random() * 2 - 1,
    y: Math.random() * 2 - 1,
    r: 0.4 + Math.random() * 0.85,
    tw: Math.random() * TAU,
    a: 0.18 + Math.random() * 0.22
  });
}

var probeAngle = -Math.PI / 2;
var ringTarget = 0;
var ringFrac = 0;
var flipFrom = 0;
var flipTo = 0;
var flipT = 1;
var flipDur = FLIP_TIME;
var probeAlive = true;
var visualTime = 0;
var readySpin = 0;
var moonMean = Math.PI;

var runTime = 0;
// The score is the count of debris collected, so it is a plain integer.
var salvageCount = 0;
var streak = 0;
var streakTimer = 0;
var maxStreak = 0;
var grazes = 0;
var lastFlipAt = -999;
var lastFlipDur = 0;

var shards = [];
var orbs = [];
var particles = [];
var debris = [];
var wreckChunks = [];
var floaters = [];

var nextGateAngle = 0;
var spawnSkipped = 0;
var lastBlocked = 0;
var blockedRunLength = 0;
var crashAt = 0;
var lostUiShown = false;
var recorded = false;
var lastHudKey = '';
var finalStats = null;

var audio = null;

function bestScore() { return memorySave.bestScore; }
// One scale authority for the whole playfield: the smaller side of the window,
// so the rings always fit, capped so the outer ring never exceeds 80% of the
// window height. Without the cap a wide or short window swells the rings until
// they read as a diagram; with it the phone is untouched (the cap never binds
// in portrait) and every other aspect ratio keeps the same picture, smaller.
function fieldBase() { return Math.max(120, Math.min(viewW || 360, viewH || 640)); }
function unit() { return Math.min(fieldBase(), ((viewH || 640) * 0.80) / 0.83); }
function centre() {
  // When the height cap is what decides the scale the playfield is a disc in a
  // wide window: centre it in the window. In portrait keep the low centre that
  // leaves room for the HUD above the planet.
  var capped = unit() < fieldBase() - 0.5;
  return { x: viewW / 2, y: viewH * (capped ? 0.5 : 0.54) };
}
function shrinkScale() { return 1 - Math.min(0.16, difficulty() * 0.16); }
function innerRadius() { return unit() * 0.295 * shrinkScale(); }
function outerRadius() { return unit() * 0.415 * shrinkScale(); }
function probeRadius() { return Math.max(9, unit() * 0.032); }
function posAt(angle, frac) {
  var c = centre();
  var r = lerp(innerRadius(), outerRadius(), frac);
  return { x: c.x + Math.cos(angle) * r, y: c.y + Math.sin(angle) * r };
}
function ringPos(angle, ring) { return posAt(angle, ring); }
// Difficulty is a pure clock: the ring speeds up on elapsed play, never on the
// score, so a player who gathers a lot of debris does not accelerate the ramp.
function difficulty() { return clamp(runTime / RAMP_SECONDS, 0, 1); }
function angularSpeed() { return START_SPEED + (MAX_SPEED - START_SPEED) * difficulty(); }
function gateInterval() { return Math.max(MIN_GATE_INTERVAL, 1.20 - difficulty() * 0.30); }
function objectCount() {
  // thresholds are the old score cuts (800/2000/3200 of 9000) as difficulty
  var d = difficulty();
  if (d < 0.089) return 1;
  if (d < 0.222) return Math.random() < 0.75 ? 1 : 2;
  if (d < 0.356) {
    var r1 = Math.random();
    if (r1 < 0.45) return 1;
    if (r1 < 0.85) return 2;
    return 3;
  }
  var r = Math.random();
  if (r < 0.3) return 1;
  if (r < 0.75) return 2;
  return 3;
}

// ---- audio (synthesized only, created/resumed from user gestures) ----
function ensureAudio() {
  try {
    if (!audio) {
      var AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      var actx = new AudioCtor();
      var master = actx.createGain();
      master.gain.value = memorySave.muted ? 0 : 0.45;
      master.connect(actx.destination);
      audio = { ctx: actx, master: master };
    }
    if (audio.ctx.state === 'suspended' && phase !== 'paused') { audio.ctx.resume(); }
  } catch (e) { /* audio is optional feedback */ }
}
function applyMute() {
  try { if (audio) audio.master.gain.value = memorySave.muted ? 0 : 0.45; } catch (e) {}
}
function suspendAudio() {
  try { if (audio && audio.ctx.state === 'running') audio.ctx.suspend(); } catch (e) {}
}
function resumeAudio() {
  ensureAudio();
  try {
    if (audio && !memorySave.muted && audio.ctx.state === 'suspended') audio.ctx.resume();
    applyMute();
  } catch (e) {}
}
function tone(freq, endFreq, dur, type, vol, delay) {
  if (!audio || memorySave.muted) return;
  delay = delay || 0;
  try {
    var actx = audio.ctx;
    var t = actx.currentTime + delay;
    var osc = actx.createOscillator();
    var gain = actx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(freq, 1), t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(endFreq, 1), t + dur);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(gain);
    gain.connect(audio.master);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  } catch (e) {}
}
function sfxFlip() { tone(520, 920, 0.09, 'triangle', 0.12); }
function sfxOrb(s) {
  var scale = [660, 740, 830, 990, 1175, 1320];
  var base = scale[Math.min(scale.length - 1, Math.floor(s / 2))];
  tone(base, base * 1.01, 0.09, 'sine', 0.16);
  tone(base * 1.5, base * 1.5, 0.07, 'sine', 0.08, 0.04);
}
function sfxGraze() {
  tone(1240, 1560, 0.07, 'sine', 0.12);
  tone(1860, 1860, 0.05, 'triangle', 0.06, 0.03);
}
function sfxCrash() {
  tone(160, 42, 0.35, 'sawtooth', 0.22);
  if (!audio || memorySave.muted) return;
  try {
    var actx = audio.ctx;
    var len = Math.floor(actx.sampleRate * 0.22);
    var buffer = actx.createBuffer(1, len, actx.sampleRate);
    var data = buffer.getChannelData(0);
    for (var i = 0; i < len; i += 1) { data[i] = (Math.random() * 2 - 1) * (1 - i / len); }
    var src = actx.createBufferSource();
    src.buffer = buffer;
    var gain = actx.createGain();
    gain.gain.value = 0.18;
    src.connect(gain);
    gain.connect(audio.master);
    src.start();
  } catch (e) {}
}

// ---- particles & floaters ----
var PARTICLE_CAP = 260;
var freeParticles = [];
function burst(x, y, color, count, speed, life, size) {
  for (var i = 0; i < count; i += 1) {
    var a = Math.random() * TAU;
    var v = speed * (0.3 + Math.random() * 0.7);
    var p = freeParticles.pop();
    if (!p) {
      if (particles.length >= PARTICLE_CAP) continue;
      p = {};
      particles.push(p);
    }
    p.x = x;
    p.y = y;
    p.vx = Math.cos(a) * v;
    p.vy = Math.sin(a) * v;
    p.life = life * (0.6 + Math.random() * 0.6);
    p.maxLife = life;
    p.size = size * (0.6 + Math.random() * 0.8);
    p.color = color;
  }
}
function addFloater(x, y, text, color) {
  // Stagger: two labels landing at once (a graze and a crash) stack upward
  // instead of printing on top of each other.
  var fy = y;
  for (var si = 0; si < floaters.length; si += 1) {
    var sf = floaters[si];
    if (Math.abs(sf.x - x) < 110 && Math.abs(sf.y - fy) < 30) fy = sf.y - 30;
  }
  floaters.push({ x: x, y: fy, life: 0.9, maxLife: 0.9, text: text, color: color });
  if (floaters.length > 14) floaters.shift();
}
function updateParticles(dt) {
  var drag = Math.max(0, 1 - 2.4 * dt);
  particles.forEach(function (p) {
    p.life -= dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= drag;
    p.vy *= drag;
  });
  var alive = 0;
  for (var pi = 0; pi < particles.length; pi += 1) {
    var pp = particles[pi];
    if (pp.life > 0) { particles[alive] = pp; alive += 1; }
    else if (freeParticles.length < PARTICLE_CAP) freeParticles.push(pp);
  }
  particles.length = alive;
}
function updateFloaters(dt) {
  floaters.forEach(function (f) { f.life -= dt; f.y -= 36 * dt; });
  floaters = floaters.filter(function (f) { return f.life > 0; });
}

// Ship breakup on death: hull-colored shards that tumble away from the
// crash point so what killed you stays readable during the reveal.
function spawnDebris(x, y) {
  var colors = ['#e8eef7', '#9fb4cc', '#f59e0b', '#7d94b4', '#ffffff'];
  debris = [];
  for (var i = 0; i < 8; i += 1) {
    var a = Math.random() * TAU;
    var v = 60 + Math.random() * 170;
    var life = 0.55 + Math.random() * 0.35;
    debris.push({
      x: x, y: y,
      vx: Math.cos(a) * v, vy: Math.sin(a) * v,
      rot: Math.random() * TAU,
      vr: (Math.random() - 0.5) * 14,
      life: life, maxLife: life,
      size: 5 + Math.random() * 8,
      color: colors[i % colors.length]
    });
  }
}
function updateDebris(dt) {
  var drag = Math.max(0, 1 - 1.6 * dt);
  debris.forEach(function (d) {
    d.life -= dt;
    d.x += d.vx * dt;
    d.y += d.vy * dt;
    d.vx *= drag;
    d.vy *= drag;
    d.rot += d.vr * dt;
  });
  debris = debris.filter(function (d) { return d.life > 0; });
}

// ---- wreckage ------------------------------------------------------------
// A crash cuts the ship into four chunks that fly apart and fade. It is the
// death animation only: nothing from your hull stays on the rings afterwards,
// so the debris you find is the only thing to collect.
function shipChunkRect(index) {
  return { x: (index % 2) * 0.5, y: ((index / 2) | 0) * 0.5, w: 0.5, h: 0.5 };
}
// draws a quarter of the hull sprite. The wreck is cooled toward steel so a
// piece of your own ship stays in the collectible palette, never the hazard one
function drawShipChunk(variant, index, cx, cy, size, rot, alpha) {
  var key = shipReady(variant) ? shipKey(variant) : null;
  if (!key) return false;
  var img = sprites[key];
  var baked = chunkCache[key + '|' + index];
  var srcW = baked ? baked.width : Math.round(shipChunkRect(index).w * img.width);
  var srcH = baked ? baked.height : Math.round(shipChunkRect(index).h * img.height);
  var sc = size / Math.max(srcW, srcH);
  var dw = srcW * sc;
  var dh = srcH * sc;
  ctx.save();
  if (alpha !== undefined) ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  if (baked) {
    ctx.drawImage(baked, -dw / 2, -dh / 2, dw, dh);
  } else {
    var r = shipChunkRect(index);
    ctx.drawImage(img, r.x * img.width, r.y * img.height, srcW, srcH, -dw / 2, -dh / 2, dw, dh);
  }
  ctx.restore();
  return true;
}
function spawnWreck(x, y) {
  var base = Math.atan2(y - centre().y, x - centre().x);
  for (var i = 0; i < 4; i += 1) {
    var a = base + (i - 1.5) * 0.52;
    var v = 90 + Math.random() * 120;
    var life = 0.72 + Math.random() * 0.26;
    wreckChunks.push({
      x: x, y: y,
      vx: Math.cos(a) * v, vy: Math.sin(a) * v,
      rot: Math.random() * TAU,
      vr: (Math.random() - 0.5) * 9,
      life: life, maxLife: life,
      index: i,
      variant: shipVariant
    });
  }
}
function updateWreck(dt) {
  var drag = Math.max(0, 1 - 1.5 * dt);
  wreckChunks.forEach(function (c) {
    c.life -= dt;
    c.x += c.vx * dt;
    c.y += c.vy * dt;
    c.vx *= drag;
    c.vy *= drag;
    c.rot += c.vr * dt;
  });
  wreckChunks = wreckChunks.filter(function (c) { return c.life > 0; });
}

// ---- HUD / overlays (DOM) ----
var lastPunchScore = 0;
function pushHud(force) {
  var score = salvageCount;
  var key = score + '|' + streak + '|' + grazes + '|' + bestScore();
  if (force || key !== lastHudKey) {
    lastHudKey = key;
    if (score > lastPunchScore) {
      hudScoreEl.classList.remove('punch');
      void hudScoreEl.offsetWidth;
      hudScoreEl.classList.add('punch');
    }
    lastPunchScore = score;
    hudScoreEl.textContent = formatCount(score);
    var bestShown = Math.max(bestScore(), score);
    var html = 'BEST ' + formatCount(bestShown);
    if (streak > 0) html += ' · STREAK ' + streak;
    if (grazes > 0) html += ' · GRAZES ' + grazes;
    hudSubEl.innerHTML = html;
  }
}
function setPhaseUi(next) {
  phaseUi = next;
  readyOverlay.style.display = next === 'ready' ? 'flex' : 'none';
  pausedOverlay.style.display = next === 'paused' ? 'flex' : 'none';
  lostOverlay.style.display = (next === 'lost' && finalStats) ? 'flex' : 'none';
  if (bestScore() > 0) {
    readyBestEl.textContent = 'BEST ' + formatCount(bestScore());
    readyBestEl.style.display = 'block';
  } else {
    readyBestEl.style.display = 'none';
  }
  hudScoreEl.parentNode.style.display = next === 'ready' ? 'none' : '';
  muteBtn.textContent = memorySave.muted ? 'UNMUTE' : 'MUTE';
  muteBtn.setAttribute('aria-label', memorySave.muted ? 'Unmute sound' : 'Mute sound');
  var showPause = false;
  pauseBtn.style.display = showPause ? '' : 'none';
  pauseBtn.textContent = next === 'paused' ? 'RESUME' : 'PAUSE';
  pauseBtn.setAttribute('aria-label', next === 'paused' ? 'Resume game' : 'Pause game');
  restartBtn.style.display = 'none';
  if (next === 'paused') {
    pausedScoreEl.textContent = 'SCORE ' + formatCount(salvageCount);
    pausedBestEl.textContent = 'BEST ' + formatCount(Math.max(bestScore(), salvageCount));
  }
  if (next === 'lost' && finalStats) {
    lostScoreEl.textContent = 'SCORE ' + formatCount(finalStats.score);
    if (finalStats.isNewBest) {
      lostBestEl.innerHTML = '<span class="new-best">NEW BEST ' + formatCount(finalStats.best) + '</span>';
      lostBestEl.className = '';
      lostScoreEl.parentNode.querySelectorAll('.new-best');
    } else {
      lostBestEl.textContent = 'BEST ' + formatCount(finalStats.best);
    }
    lostStatsEl.textContent = 'GRAZES ' + finalStats.grazes + ' · MAX STREAK ' + finalStats.maxStreak;
  }
}

// ---- spawning: one ring blocked per gate, the other always clear ----
// Rocks are never stacked. Two hazards in the same lane always keep a clear
// gap between their drawn edges, and a pickup is never buried inside a rock.
// A spot that cannot be cleared is skipped rather than forced.
function rockRadiusPx(sizeFactor) { return Math.max(10, unit() * 0.046) * sizeFactor * 0.86; }
function orbRadiusPx() { return Math.max(8, unit() * 0.028) * 1.9; }
function spawnGapPx() { return Math.max(4, unit() * 0.012); }
function spotClear(ring, angle, radius) {
  var gap = spawnGapPx();
  var p = ringPos(angle, ring);
  var i, q, d;
  for (i = 0; i < shards.length; i += 1) {
    // only the same lane matters: lanes may line up, that is a fair squeeze
    if (shards[i].ring !== ring) continue;
    q = ringPos(shards[i].angle, shards[i].ring);
    d = Math.sqrt((q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y));
    if (d < rockRadiusPx(shards[i].sizeFactor) + radius + gap) return false;
  }
  for (i = 0; i < orbs.length; i += 1) {
    if (orbs[i].taken) continue;
    q = ringPos(orbs[i].angle, orbs[i].ring);
    d = Math.sqrt((q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y));
    if (d < orbRadiusPx() + radius + gap) return false;
  }
  return true;
}
function spawnGate(atAngle) {
  var blocked = Math.random() < 0.5 ? 0 : 1;
  if (blocked === lastBlocked && blockedRunLength >= 2) { blocked = blocked === 0 ? 1 : 0; }
  if (blocked === lastBlocked) { blockedRunLength += 1; }
  else { lastBlocked = blocked; blockedRunLength = 1; }

  var count = objectCount();
  var stepAngle = 0.17;
  var clusterWidth = (count - 1) * stepAngle;
  var nudges = [0, 0.06, -0.06, 0.12, -0.12, 0.18, -0.18];
  for (var i = 0; i < count; i += 1) {
    var sizeFactor = 0.9 + Math.random() * 0.25;
    var want = atAngle - clusterWidth / 2 + i * stepAngle + (Math.random() * 0.04 - 0.02);
    var rockR = rockRadiusPx(sizeFactor);
    var placed = false;
    for (var t = 0; t < nudges.length && !placed; t += 1) {
      var spot = want + nudges[t];
      if (!spotClear(blocked, spot, rockR)) continue;
      shards.push({
        angle: spot,
        ring: blocked,
        sizeFactor: sizeFactor,
        close: false,
        awarded: false
      });
      placed = true;
    }
    if (!placed) spawnSkipped += 1;
  }
  var baitOnBlocked = Math.random() < 0.68;
  var orbRing = baitOnBlocked ? blocked : (blocked === 0 ? 1 : 0);
  var orbAngle = orbRing === blocked ? atAngle - clusterWidth / 2 - 0.55 : atAngle - 0.22;
  var orbR = orbRadiusPx();
  var orbPlaced = false;
  for (var ot = 0; ot < nudges.length && !orbPlaced; ot += 1) {
    var oSpot = orbAngle + nudges[ot] * 1.5;
    if (!spotClear(orbRing, oSpot, orbR)) continue;
    orbs.push({
      angle: oSpot,
      ring: orbRing,
      taken: false,
      seed: Math.random() * TAU,
      // fixed at spawn so the piece never flickers mid-flight
      variant: (Math.random() * DEBRIS_KEYS.length) | 0,
      // slow, one direction per piece: salvage turning, never a tumbling rock
      drift: (Math.random() < 0.5 ? -1 : 1) * (0.00026 + Math.random() * 0.00012)
    });
    orbPlaced = true;
  }
  if (!orbPlaced) spawnSkipped += 1;

  var spacing = angularSpeed() * gateInterval() * (1 + Math.random() * 0.12);
  nextGateAngle = atAngle + spacing;
}
function spawnGatesAhead() {
  var lookahead = probeAngle + 4.6;
  var guard = 0;
  while (nextGateAngle < lookahead && guard < 24) {
    spawnGate(nextGateAngle);
    guard += 1;
  }
}

// ---- world reset (in place; never a remount or reload) ----
function resetWorld(toPhase) {
  probeAngle = -Math.PI / 2;
  ringTarget = 0;
  ringFrac = 0;
  flipFrom = 0;
  flipTo = 0;
  flipT = 1;
  flipDur = FLIP_TIME;
  probeAlive = true;
  readySpin = 0;
  runTime = 0;
  salvageCount = 0;
  streak = 0;
  streakTimer = 0;
  maxStreak = 0;
  grazes = 0;
  lastFlipAt = -999;
  lastFlipDur = 0;
  shards = [];
  orbs = [];
  particles = [];
  debris = [];
  wreckChunks = [];
  floaters = [];
  lastBlocked = 0;
  blockedRunLength = 0;
  spawnSkipped = 0;
  recorded = false;
  lostUiShown = false;
  finalStats = null;
  // ~3.8s of grace before the first gate can reach the probe at start
  // speed (5.2 rad / 1.35 rad/s).
  nextGateAngle = probeAngle + 5.2;
  spawnGatesAhead();
  phase = toPhase;
  lastTime = performance.now();
  accumulator = 0;
  setPhaseUi(toPhase);
  pushHud(true);
}
function startGame() {
  if (phase !== 'ready') return;
  resetWorld('playing');
  ensureAudio();
  portal.gameplayStart();
  pushHud(true);
}
function restartRun() {
  chooseShip();
  resetWorld('playing');
  ensureAudio();
  resumeAudio();
  portal.gameplayStart();
}
function flip() {
  if (phase !== 'playing') return;
  ensureAudio();
  lastFlipAt = runTime;
  lastFlipDur = Math.max(0.08, FLIP_TIME * Math.abs(flipTo - flipFrom));
  var target = ringTarget === 0 ? 1 : 0;
  ringTarget = target;
  flipFrom = ringFrac;
  flipTo = target;
  flipT = 0;
  flipDur = Math.max(0.08, FLIP_TIME * Math.abs(flipTo - flipFrom));
  sfxFlip();
  var p = posAt(probeAngle, ringFrac);
  burst(p.x, p.y, '#8fe3ff', 5, 70, 0.28, 3);
}
function endGame() {
  if (phase === 'lost') return;
  phase = 'lost';
  crashAt = performance.now();
  probeAlive = false;
  var finalScore = salvageCount;
  var p = posAt(probeAngle, ringFrac);
  burst(p.x, p.y, '#ffb35c', 26, 190, 0.7, 4);
  burst(p.x, p.y, '#ffffff', 12, 120, 0.5, 3);
  spawnDebris(p.x, p.y);
  spawnWreck(p.x, p.y);
  addFloater(p.x, p.y - Math.max(58, unit() * 0.075), 'CRASHED', '#ffb35c');
  sfxCrash();
  shakeT = 0.42;
  shakeMag = Math.max(10, unit() * 0.018);
  flashT = 0.38;
  var isNewBest = finalScore > bestScore() && finalScore > 0;
  finalStats = {
    score: finalScore,
    best: Math.max(bestScore(), finalScore),
    grazes: grazes,
    maxStreak: maxStreak,
    isNewBest: isNewBest
  };
  if (!recorded) {
    recorded = true;
    try { recordRunSave(finalScore, maxStreak); } catch (e) {}
  }
  pushHud(true);
}

// The Run over card is held back DEATH_REVEAL_MS so the breakup and the
// killer rock stay visible first. Portal stop/interstitial fire with
// the card; tap-to-restart lockout (450ms) still outlasts the reveal.
function revealLost() {
  if (lostUiShown || phase !== 'lost') return;
  lostUiShown = true;
  portal.gameplayStop();
  portal.interstitial();
  setPhaseUi('lost');
}
function pauseGame() {
  if (phase !== 'playing') return;
  phase = 'paused';
  suspendAudio();
  portal.pause();
  setPhaseUi('paused');
  pushHud(true);
}
function resumeGame() {
  if (phase !== 'paused') return;
  phase = 'playing';
  lastTime = performance.now();
  accumulator = 0;
  ensureAudio();
  resumeAudio();
  portal.resume();
  setPhaseUi('playing');
  pushHud(true);
}
function togglePause() {
  if (phase === 'playing') pauseGame();
  else if (phase === 'paused') resumeGame();
}
function toggleMute() {
  memorySave.muted = !memorySave.muted;
  persistSave();
  ensureAudio();
  applyMute();
  setPhaseUi(phaseUi);
}

// ---- fixed-step simulation ----
function update(dt) {
  runTime += dt;
  var speed = angularSpeed();
  probeAngle += speed * dt;

  if (flipT < 1) {
    flipT = Math.min(1, flipT + dt / flipDur);
    ringFrac = lerp(flipFrom, flipTo, smoothstep(flipT));
  }
  if (streakTimer > 0) {
    streakTimer -= dt;
    if (streakTimer <= 0) streak = 0;
  }
  spawnGatesAhead();

  var u = unit();
  var probeP = posAt(probeAngle, ringFrac);
  var pRadius = probeRadius();
  var collectDist = pRadius + Math.max(8, u * 0.028) + u * 0.02;
  var grazeBand = Math.max(18, u * 0.075);

  for (var oi = 0; oi < orbs.length; oi += 1) {
    var orb = orbs[oi];
    if (orb.taken) continue;
    var op = ringPos(orb.angle, orb.ring);
    var odx = op.x - probeP.x;
    var ody = op.y - probeP.y;
    if (Math.sqrt(odx * odx + ody * ody) < collectDist) {
      orb.taken = true;
      streak += 1;
      maxStreak = Math.max(maxStreak, streak);
      streakTimer = 3.5;
      salvageCount += 1;
      addFloater(op.x, op.y - Math.max(38, unit() * 0.046), '+1', '#7df0d4');
      burst(op.x, op.y, '#7df0d4', 12, 120, 0.45, 3.5);
      sfxOrb(streak);
    }
  }

  for (var si2 = 0; si2 < shards.length; si2 += 1) {
    var shard = shards[si2];
    var sp = ringPos(shard.angle, shard.ring);
    var dx = sp.x - probeP.x;
    var dy = sp.y - probeP.y;
    var dist = Math.sqrt(dx * dx + dy * dy);
    var sizePx = Math.max(10, u * 0.046) * shard.sizeFactor;
    var collideDist = pRadius * 0.90 + sizePx * 0.60;
    if (dist < collideDist) { endGame(); return; }
    var behind = probeAngle - shard.angle;
    if (dist < collideDist + grazeBand && behind > -0.15 && !shard.close) {
      shard.close = true;
      shard.closeAt = runTime;
    }
    var flipGap = shard.closeAt - lastFlipAt;
    if (shard.close && !shard.awarded && behind > 0.08 && flipGap >= -GRAZE_FLIP_WINDOW && flipGap <= lastFlipDur + GRAZE_FLIP_WINDOW) {
      shard.awarded = true;
      grazes += 1;
      streak += 1;
      maxStreak = Math.max(maxStreak, streak);
      streakTimer = 3.5;
      addFloater(sp.x, sp.y - Math.max(48, unit() * 0.058), 'GRAZE', '#ffd166');
      burst(sp.x, sp.y, '#ffd166', 8, 100, 0.4, 3);
      sfxGraze();
    }
  }

  shards = shards.filter(function (s) { return probeAngle - s.angle < 0.7; });
  orbs = orbs.filter(function (o) { return !o.taken && probeAngle - o.angle < 0.7; });
  updateParticles(dt);
  updateWreck(dt);
  updateFloaters(dt);
  pushHud(false);
}

// ---- rendering (all shapes drawn in code; no images) ----
// The engine trail: short, bright, and the only one in the frame, so the eye
// finds the player before it parses a silhouette.
// one slow breath plus a little flutter, so the exhaust pulses instead of
// burning at a constant length
function thrusterPulse(t) {
  if (phase === 'paused') return 0.9;
  return 0.86 + 0.24 * Math.sin(t / 170) + 0.05 * Math.sin(t / 41);
}
function drawEngineTrail(p, tx, ty, pr, flicker, now) {
  var nx = -ty;
  var ny = tx;
  function pt(along, side) { return { x: p.x + tx * along + nx * side, y: p.y + ty * along + ny * side }; }
  var back = -pr * 0.90;
  var midA = back - pr * 0.85 * flicker;
  var tipA = back - pr * 2.75 * flicker;
  var l1 = pt(back, pr * 0.30);
  var r1 = pt(back, -pr * 0.30);
  var lm = pt(midA, pr * 0.36);
  var rm = pt(midA, -pr * 0.36);
  var tip = pt(tipA, 0);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(l1.x, l1.y);
  ctx.quadraticCurveTo(lm.x, lm.y, tip.x, tip.y);
  ctx.quadraticCurveTo(rm.x, rm.y, r1.x, r1.y);
  ctx.closePath();
  var plume = ctx.createLinearGradient(l1.x, l1.y, tip.x, tip.y);
  plume.addColorStop(0, 'rgba(224, 252, 255, 1)');
  plume.addColorStop(0.35, 'rgba(140, 230, 255, 0.70)');
  plume.addColorStop(0.72, 'rgba(96, 196, 255, 0.28)');
  plume.addColorStop(1, 'rgba(90, 190, 255, 0)');
  ctx.fillStyle = plume;
  ctx.shadowColor = 'rgba(120, 225, 255, 0.9)';
  ctx.shadowBlur = 12;
  ctx.fill();
  ctx.shadowBlur = 0;
  // hot core, and the burn right on the nozzle so the streak has an anchor
  var cl = pt(back, pr * 0.15);
  var cr = pt(back, -pr * 0.15);
  var cm = pt(midA, pr * 0.13);
  var cml = pt(midA, -pr * 0.13);
  var ct = pt(back - pr * 1.35 * flicker, 0);
  ctx.beginPath();
  ctx.moveTo(cl.x, cl.y);
  ctx.quadraticCurveTo(cm.x, cm.y, ct.x, ct.y);
  ctx.quadraticCurveTo(cml.x, cml.y, cr.x, cr.y);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.97)';
  ctx.fill();
  var burn = pt(back, 0);
  ctx.beginPath();
  ctx.arc(burn.x, burn.y, pr * 0.26, 0, TAU);
  ctx.fillStyle = 'rgba(255, 255, 255, 1)';
  ctx.fill();
  // sparks shed off the plume
  for (var si = 1; si <= 3; si += 1) {
    var jitter = Math.sin(now / 95 + si * 2.1) * pr * 0.15;
    var sp = pt(back - pr * (0.45 + si * 0.4) * flicker, jitter);
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, Math.max(0.8, pr * (0.10 - si * 0.02)), 0, TAU);
    ctx.fillStyle = 'rgba(190, 245, 255, ' + (0.72 - si * 0.17).toFixed(2) + ')';
    ctx.fill();
  }
  ctx.restore();
}
function drawRingTrack(radius, active) {
  var c = centre();
  var u = unit();
  var dashOffset = -(visualTime * 1000) / 20;
  ctx.save();
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius, 0, TAU);
  ctx.strokeStyle = active ? 'rgba(56, 189, 248, 0.13)' : 'rgba(96, 165, 250, 0.06)';
  ctx.lineWidth = Math.max(5, u * 0.0255);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius - Math.max(4, u * 0.022), 0, TAU);
  ctx.strokeStyle = active ? 'rgba(125, 230, 255, 0.20)' : 'rgba(165, 205, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius + Math.max(4, u * 0.022), 0, TAU);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius, 0, TAU);
  ctx.strokeStyle = active ? 'rgba(110, 230, 255, 0.20)' : 'rgba(150, 200, 255, 0.10)';
  ctx.lineWidth = Math.max(1.5, u * 0.0045);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius, 0, TAU);
  ctx.strokeStyle = active ? 'rgba(125, 230, 255, 0.85)' : 'rgba(165, 205, 255, 0.28)';
  ctx.lineWidth = Math.max(1.5, u * 0.0045);
  ctx.setLineDash([Math.max(5, u * 0.02), Math.max(6, u * 0.024)]);
  ctx.lineDashOffset = dashOffset;
  if (active) { ctx.shadowColor = 'rgba(80, 200, 255, 0.7)'; ctx.shadowBlur = 10; }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.shadowBlur = 0;
  var laneNow = visualTime * 1000;
  var pulseBase = laneNow / 900;
  for (var k = 0; k < 3; k += 1) {
    var start = pulseBase + (k * TAU) / 3;
    ctx.beginPath();
    ctx.arc(c.x, c.y, radius, start, start + 0.22);
    ctx.strokeStyle = active ? 'rgba(190, 242, 255, 0.95)' : 'rgba(147, 197, 253, 0.35)';
    ctx.lineWidth = Math.max(1.5, u * 0.0062);
    ctx.lineCap = 'round';
    if (active) { ctx.shadowColor = 'rgba(80, 200, 255, 0.8)'; ctx.shadowBlur = 8; }
    ctx.stroke();
    ctx.shadowBlur = 0;
  }
  ctx.lineCap = 'butt';
  var nodeSpin = laneNow / 2600;
  for (var i = 0; i < 12; i += 1) {
    var a = nodeSpin + (i * TAU) / 12;
    var nx = c.x + Math.cos(a) * radius;
    var ny = c.y + Math.sin(a) * radius;
    ctx.beginPath();
    ctx.arc(nx, ny, Math.max(1.6, u * 0.006), 0, TAU);
    ctx.fillStyle = active ? 'rgba(165, 243, 252, 0.9)' : 'rgba(147, 197, 253, 0.35)';
    ctx.fill();
  }
  ctx.restore();
}

function render() {
  if (viewW <= 0 || viewH <= 0) return;
  var u = unit();
  var c = centre();
  var now = visualTime * 1000;
  var attractSpin = phase === 'ready' ? readySpin : 0;
  var shakeAmp = shakeT > 0 ? shakeMag * (shakeT / 0.42) : 0;
  ctx.save();
  if (shakeAmp > 0) ctx.translate((Math.random() - 0.5) * shakeAmp * 2, (Math.random() - 0.5) * shakeAmp * 2);

  if (!bgGradient) {
    bgGradient = ctx.createLinearGradient(0, 0, viewW, viewH);
    bgGradient.addColorStop(0, '#05021a');
    bgGradient.addColorStop(0.38, '#0d0633');
    bgGradient.addColorStop(0.68, '#041a38');
    bgGradient.addColorStop(1, '#020208');
  }
  ctx.fillStyle = bgGradient;
  ctx.fillRect(0, 0, viewW, viewH);

  ctx.save();
  function nebula(nx, ny, nr, inner, mid) {
    var g = ctx.createRadialGradient(nx, ny, 0, nx, ny, nr);
    g.addColorStop(0, inner);
    g.addColorStop(0.55, mid);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, TAU);
    ctx.fill();
  }
  nebula(viewW * 0.86, viewH * 0.10, u * 0.9, 'rgba(192, 38, 211, 0.26)', 'rgba(88, 28, 135, 0.12)');
  nebula(viewW * 0.70, viewH * 0.20, u * 0.55, 'rgba(236, 72, 153, 0.13)', 'rgba(131, 24, 67, 0.06)');
  nebula(viewW * 0.95, viewH * 0.30, u * 0.5, 'rgba(59, 130, 246, 0.12)', 'rgba(30, 64, 175, 0.05)');
  nebula(viewW * 0.10, viewH * 0.84, u * 0.85, 'rgba(14, 165, 233, 0.20)', 'rgba(8, 47, 73, 0.09)');
  nebula(viewW * 0.24, viewH * 0.70, u * 0.5, 'rgba(45, 212, 191, 0.10)', 'rgba(19, 78, 94, 0.05)');
  nebula(viewW * 0.08, viewH * 0.18, u * 0.55, 'rgba(99, 102, 241, 0.16)', 'rgba(49, 46, 129, 0.07)');
  nebula(viewW * 0.64, viewH * 0.94, u * 0.6, 'rgba(219, 39, 119, 0.10)', 'rgba(80, 7, 36, 0.05)');
  nebula(viewW * 0.50, viewH * 0.52, u * 0.55, 'rgba(251, 191, 36, 0.05)', 'rgba(120, 53, 15, 0.02)');
  ctx.restore();

  ctx.save();
  function distantPlanet(px, py, pr2, ringed, spin) {
    ctx.save();
    ctx.translate(px, py);
    if (ringed) {
      // the ring plane precesses very slowly; the light on the body does not
      ctx.save();
      ctx.rotate(-0.32 + 0.07 * Math.sin(spin * 0.07));
      ctx.beginPath();
      ctx.ellipse(0, 0, pr2 * 2.1, pr2 * 0.55, 0, 0, TAU);
      ctx.strokeStyle = 'rgba(254, 215, 170, 0.35)';
      ctx.lineWidth = Math.max(1.5, pr2 * 0.22);
      ctx.stroke();
      ctx.restore();
    }
    var dg = ctx.createRadialGradient(-pr2 * 0.35, -pr2 * 0.35, pr2 * 0.1, 0, 0, pr2 * 1.05);
    dg.addColorStop(0, '#fde68a');
    dg.addColorStop(0.45, '#a78bfa');
    dg.addColorStop(1, '#312e81');
    ctx.beginPath();
    ctx.arc(0, 0, pr2, 0, TAU);
    ctx.fillStyle = dg;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    // surface markings travel around the disc, so the body visibly turns. They
    // are clipped to the disc and stay a third darker than the body at most:
    // this is a distant planet, it should not pull the eye off the rings.
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, pr2 * 0.97, 0, TAU);
    ctx.clip();
    for (var bnd = 0; bnd < 2; bnd += 1) {
      var ba = spin * 0.11 + bnd * Math.PI;
      ctx.beginPath();
      ctx.ellipse(Math.cos(ba) * pr2 * 0.40, Math.sin(ba) * pr2 * 0.20, pr2 * 0.50, pr2 * 0.28, 0, 0, TAU);
      ctx.fillStyle = 'rgba(2, 6, 23, 0.24)';
      ctx.fill();
    }
    ctx.restore();
    ctx.restore();
  }
  distantPlanet(viewW * (0.10 + 0.030 * Math.sin(visualTime * 0.050)), viewH * (0.15 + 0.022 * Math.cos(visualTime * 0.043)), u * 0.045, true, visualTime);
  if (phase !== 'paused') {
    var shootCycle = Math.floor(now / 9000);
    var shootT = (now % 9000) / 9000;
    if (shootT < 0.11) {
      var p = shootT / 0.11;
      var sx = viewW * (0.14 + ((shootCycle * 37) % 55) / 100) + p * viewW * 0.34;
      var sy = viewH * (0.08 + ((shootCycle * 53) % 38) / 100) + p * viewH * 0.16;
      // tail is a third of its old length, keeping the same slope, and the
      // weight of the mark now scales with the viewport instead of a fixed 2px
      var tx = sx - u * 0.10;
      var ty = sy - u * 0.0467;
      var headR = Math.max(2.2, u * 0.0042);
      var glowR = headR * 3.2;
      var hg = ctx.createRadialGradient(sx, sy, 0, sx, sy, glowR);
      hg.addColorStop(0, 'rgba(255,255,255,0.50)');
      hg.addColorStop(0.45, 'rgba(226,240,255,0.18)');
      hg.addColorStop(1, 'rgba(190,220,255,0)');
      ctx.beginPath();
      ctx.arc(sx, sy, glowR, 0, TAU);
      ctx.fillStyle = hg;
      ctx.fill();
      var sg = ctx.createLinearGradient(sx, sy, tx, ty);
      sg.addColorStop(0, 'rgba(255,255,255,0.9)');
      sg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.strokeStyle = sg;
      ctx.lineWidth = Math.max(1.5, u * 0.0033);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, sy, headR, 0, TAU);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineCap = 'butt';
    }
  }
  ctx.restore();

  var starColors = ['#ffffff', '#bfdbfe', '#fbcfe8', '#a5f3fc'];
  ctx.save();
  for (var fj = 0; fj < farStars.length; fj += 1) {
    var fs = farStars[fj];
    var fx = (fs.x * 0.5 + 0.5) * viewW;
    var fy = (fs.y * 0.5 + 0.5) * viewH;
    if (fx < -4 || fx > viewW + 4 || fy < -4 || fy > viewH + 4) continue;
    ctx.globalAlpha = fs.a;
    ctx.fillStyle = '#dbeafe';
    ctx.beginPath();
    ctx.arc(fx, fy, fs.r, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
  ctx.save();
  for (var sti = 0; sti < stars.length; sti += 1) {
    var star = stars[sti];
    var ssx = (star.x * 0.5 + 0.5) * viewW;
    var ssy = (star.y * 0.5 + 0.5) * viewH;
    if (ssx < -6 || ssx > viewW + 6 || ssy < -6 || ssy > viewH + 6) continue;
    var color = starColors[Math.floor(star.tw) % starColors.length];
    ctx.globalAlpha = star.a;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(ssx, ssy, star.r, 0, TAU);
    ctx.fill();
    if (star.sp) {
      var spike = star.r * 3.6;
      ctx.globalAlpha = star.a * 0.55;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ssx - spike, ssy);
      ctx.lineTo(ssx + spike, ssy);
      ctx.moveTo(ssx, ssy - spike);
      ctx.lineTo(ssx, ssy + spike);
      ctx.stroke();
    }
  }
  ctx.restore();

  var shrink = shrinkScale();
  drawRingTrack(innerRadius(), ringTarget === 0);
  drawRingTrack(outerRadius(), ringTarget === 1);

  // planet core: glossy swirled candy-style sphere, soft terminator and rim.
  // Close moon: a circular orbit round the planet, seen at an inclination. Its
  // radius is the planet radius plus the moon radius, so the orbit crosses the
  // limb exactly at the nodes, and the nodes are also where the moon passes
  // from behind to in front. At that instant the disc is tangent to the limb,
  // so the depth switch shows nothing: nothing is hidden or revealed except by
  // the planet's own disc. The near half crosses the face, the far half goes
  // behind. No orbit line is drawn.
  var coreR = u * 0.155 * shrink;
  var moonR = Math.max(2.5, coreR * 0.135);
  var moonA = coreR + moonR;
  var moonIncCos = 0.55;
  var moonNode = -0.32;
  var moonM = moonMean % TAU;
  if (moonM < 0) moonM += TAU;
  var moonOrbX = moonA * Math.cos(moonM);
  var moonOrbY = moonA * Math.sin(moonM);
  var moonProjY = moonOrbY * moonIncCos;
  var moonDx = moonOrbX * Math.cos(moonNode) - moonProjY * Math.sin(moonNode);
  var moonDy = moonOrbX * Math.sin(moonNode) + moonProjY * Math.cos(moonNode);
  var moonX = c.x + moonDx;
  var moonY = c.y + moonDy;
  var moonFront = moonOrbY >= 0;
  function drawMoon() {
    var mr = moonR;
    var lx = LIGHT_X;
    var ly = LIGHT_Y;
    var wall = Math.max(0.6, mr * 0.05);
    ctx.save();
    ctx.translate(moonX, moonY);
    // unlit body behind the shaded surface, so the edge stays solid
    ctx.beginPath();
    ctx.arc(0, 0, mr, 0, TAU);
    ctx.fillStyle = '#2f3546';
    ctx.fill();
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, mr, 0, TAU);
    ctx.clip();
    // surface first, flat and unlit: the moon is 8-19px across on screen, so it
    // carries a single base tone. Craters at that size are pale dots, not detail.
    ctx.beginPath();
    ctx.arc(0, 0, mr, 0, TAU);
    ctx.fillStyle = '#d9dfec';
    ctx.fill();
    // light: the same sun as the planet. A gradient along the light axis shades
    // the disc, and the terminator lands LIGHT_TERM radii toward the light from
    // the moon's centre, the same offset the planet overlay uses. The falloff
    // across the terminator is narrow (a bare rock, no atmosphere) but not a
    // hard cut, and the dark limb keeps a little starlight so the edge reads.
    var shade = ctx.createLinearGradient(lx * mr, ly * mr, -lx * mr, -ly * mr);
    var termAt = 0.5 + LIGHT_TERM / 2; // 0 = sunward limb, 1 = anti-sun limb
    var soft = 0.07;
    shade.addColorStop(0, 'rgba(255, 255, 255, 1)');
    shade.addColorStop(clamp(termAt - soft, 0, 1), 'rgba(250, 252, 255, 1)');
    shade.addColorStop(clamp(termAt, 0, 1), 'rgba(206, 214, 232, 1)');
    shade.addColorStop(clamp(termAt + soft, 0, 1), 'rgba(100, 108, 130, 1)');
    shade.addColorStop(1, 'rgba(58, 64, 84, 1)');
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = shade;
    ctx.fillRect(-mr, -mr, mr * 2, mr * 2);
    // limb darkening: without it the lit half reads as a flat coin, because the
    // terminator gradient only varies along the light axis. This is the sphere
    // turning away from the camera at every edge, strongest on the night side.
    var limb = ctx.createRadialGradient(lx * mr * 0.22, ly * mr * 0.22, mr * 0.10, 0, 0, mr * 1.02);
    limb.addColorStop(0, 'rgba(255, 255, 255, 1)');
    limb.addColorStop(0.60, 'rgba(248, 250, 255, 1)');
    limb.addColorStop(1, 'rgba(176, 184, 204, 1)');
    ctx.fillStyle = limb;
    ctx.fillRect(-mr, -mr, mr * 2, mr * 2);
    ctx.globalCompositeOperation = 'source-over';
    // faint rim light on the sunward limb, so the lit edge catches the sun
    var rimGrad = ctx.createLinearGradient(-lx * mr, -ly * mr, lx * mr, ly * mr);
    rimGrad.addColorStop(0, 'rgba(188, 202, 232, 0)');
    rimGrad.addColorStop(0.55, 'rgba(206, 220, 245, 0.06)');
    rimGrad.addColorStop(1, 'rgba(238, 247, 255, 0.30)');
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(0.5, mr - wall * 0.45), 0, TAU);
    ctx.strokeStyle = rimGrad;
    ctx.lineWidth = wall;
    ctx.stroke();
    ctx.restore();
    ctx.restore();
  }
  // far half of the orbit goes behind the planet; the near half is drawn again
  // over the planet once the disc is in place, so it crosses the face.
  if (!moonFront) drawMoon();

  if (spriteReady('planet')) {
    // full-bleed disc: the image is its own bounding box, so it maps straight
    // onto the planet radius with no padding to account for
    var pHalo = ctx.createRadialGradient(c.x, c.y, coreR * 0.88, c.x, c.y, coreR * 1.45);
    pHalo.addColorStop(0, 'rgba(244, 114, 182, 0.20)');
    pHalo.addColorStop(0.55, 'rgba(167, 139, 250, 0.10)');
    pHalo.addColorStop(1, 'rgba(167, 139, 250, 0)');
    ctx.fillStyle = pHalo;
    ctx.beginPath();
    ctx.arc(c.x, c.y, coreR * 1.45, 0, TAU);
    ctx.fill();
    var planetSpin = (now / 1000) * 0.030;
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(planetSpin);
    drawSprite('planet', 0, 0, coreR * 2, 'width');
    ctx.restore();
    // fixed lighting: same upper-left sun as the baked highlight, laid over
    // the disc in screen space so the terminator never turns with the texture.
    // Its axis is LIGHT_X/LIGHT_Y above: the moon shades from the same vector.
    ctx.save();
    ctx.beginPath();
    ctx.arc(c.x, c.y, coreR * 0.995, 0, TAU);
    ctx.clip();
    var pLit = ctx.createLinearGradient(c.x - coreR * 0.72, c.y - coreR * 0.80, c.x + coreR * 0.62, c.y + coreR * 0.64);
    pLit.addColorStop(0, 'rgba(255,255,255,1)');
    pLit.addColorStop(0.5, 'rgba(238,230,244,1)');
    pLit.addColorStop(1, 'rgba(118,102,148,1)');
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = pLit;
    ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);
    var pHi = ctx.createRadialGradient(c.x - coreR * 0.34, c.y - coreR * 0.36, 0, c.x - coreR * 0.34, c.y - coreR * 0.36, coreR * 0.62);
    pHi.addColorStop(0, 'rgba(255,236,246,0.14)');
    pHi.addColorStop(1, 'rgba(255,236,246,0)');
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = pHi;
    ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);
    ctx.restore();
  } else {
  var planetGrad = ctx.createRadialGradient(c.x - coreR * 0.38, c.y - coreR * 0.38, coreR * 0.06, c.x, c.y, coreR * 1.08);
  planetGrad.addColorStop(0, '#ffe3f0');
  planetGrad.addColorStop(0.22, '#f9a8c9');
  planetGrad.addColorStop(0.48, '#d66bb3');
  planetGrad.addColorStop(0.74, '#7c4dbd');
  planetGrad.addColorStop(1, '#342467');
  ctx.save();
  var haloGrad = ctx.createRadialGradient(c.x, c.y, coreR * 0.88, c.x, c.y, coreR * 1.45);
  haloGrad.addColorStop(0, 'rgba(244, 114, 182, 0.20)');
  haloGrad.addColorStop(0.55, 'rgba(167, 139, 250, 0.10)');
  haloGrad.addColorStop(1, 'rgba(167, 139, 250, 0)');
  ctx.fillStyle = haloGrad;
  ctx.beginPath();
  ctx.arc(c.x, c.y, coreR * 1.45, 0, TAU);
  ctx.fill();
  var underGrad = ctx.createRadialGradient(c.x, c.y + coreR * 1.02, 0, c.x, c.y + coreR * 1.02, coreR * 0.95);
  underGrad.addColorStop(0, 'rgba(255, 150, 190, 0.16)');
  underGrad.addColorStop(1, 'rgba(255, 150, 190, 0)');
  ctx.fillStyle = underGrad;
  ctx.beginPath();
  ctx.ellipse(c.x, c.y + coreR * 1.02, coreR * 0.95, coreR * 0.38, 0, 0, TAU);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(c.x, c.y, coreR, 0, TAU);
  ctx.fillStyle = planetGrad;
  ctx.fill();
  ctx.save();
  ctx.beginPath();
  ctx.arc(c.x, c.y, coreR, 0, TAU);
  ctx.clip();
  var violetGrad = ctx.createRadialGradient(c.x + coreR * 0.45, c.y + coreR * 0.4, coreR * 0.05, c.x + coreR * 0.25, c.y + coreR * 0.25, coreR * 0.95);
  violetGrad.addColorStop(0, 'rgba(124, 77, 255, 0.38)');
  violetGrad.addColorStop(1, 'rgba(124, 77, 255, 0)');
  ctx.fillStyle = violetGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);
  var tealGrad = ctx.createRadialGradient(c.x - coreR * 0.42, c.y - coreR * 0.42, coreR * 0.05, c.x - coreR * 0.2, c.y - coreR * 0.2, coreR * 0.8);
  tealGrad.addColorStop(0, 'rgba(94, 234, 212, 0.20)');
  tealGrad.addColorStop(1, 'rgba(94, 234, 212, 0)');
  ctx.fillStyle = tealGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);
  var peachGrad = ctx.createRadialGradient(c.x + coreR * 0.45, c.y + coreR * 0.42, coreR * 0.05, c.x + coreR * 0.25, c.y + coreR * 0.25, coreR * 0.85);
  peachGrad.addColorStop(0, 'rgba(253, 186, 116, 0.18)');
  peachGrad.addColorStop(1, 'rgba(253, 186, 116, 0)');
  ctx.fillStyle = peachGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);

  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate(-0.32);
  function band(by, bw, bcolor) {
    ctx.beginPath();
    ctx.ellipse(0, by, coreR * 1.08, bw, 0, 0, TAU);
    ctx.fillStyle = bcolor;
    ctx.fill();
  }
  band(-coreR * 0.42, coreR * 0.3, 'rgba(255, 174, 205, 0.42)');
  band(-coreR * 0.05, coreR * 0.28, 'rgba(214, 120, 200, 0.30)');
  band(coreR * 0.32, coreR * 0.27, 'rgba(255, 150, 180, 0.28)');
  band(coreR * 0.68, coreR * 0.3, 'rgba(109, 64, 190, 0.32)');
  ctx.restore();

  ctx.save();
  ctx.translate(c.x - coreR * 0.22, c.y + coreR * 0.22);
  ctx.rotate(-0.32);
  function eddy(er, ecolor) {
    ctx.beginPath();
    ctx.ellipse(0, 0, er, er * 0.55, 0, 0, TAU);
    ctx.strokeStyle = ecolor;
    ctx.lineWidth = Math.max(1.5, coreR * 0.07);
    ctx.stroke();
  }
  eddy(coreR * 0.42, 'rgba(255, 200, 220, 0.22)');
  eddy(coreR * 0.29, 'rgba(255, 205, 225, 0.28)');
  eddy(coreR * 0.17, 'rgba(255, 215, 232, 0.34)');
  ctx.restore();

  ctx.beginPath();
  ctx.ellipse(c.x - coreR * 0.3, c.y - coreR * 0.34, coreR * 0.38, coreR * 0.12, -0.5, 0, TAU);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(c.x - coreR * 0.08, c.y - coreR * 0.58, coreR * 0.3, coreR * 0.09, -0.35, 0, TAU);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.fill();

  var shadeGrad = ctx.createLinearGradient(c.x - coreR * 0.55, c.y - coreR * 0.55, c.x + coreR * 0.95, c.y + coreR * 0.85);
  shadeGrad.addColorStop(0, 'rgba(18, 8, 44, 0)');
  shadeGrad.addColorStop(0.55, 'rgba(18, 8, 44, 0.10)');
  shadeGrad.addColorStop(1, 'rgba(12, 6, 36, 0.48)');
  ctx.fillStyle = shadeGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);

  var limbGrad = ctx.createRadialGradient(c.x, c.y, coreR * 0.55, c.x, c.y, coreR);
  limbGrad.addColorStop(0, 'rgba(16, 8, 44, 0)');
  limbGrad.addColorStop(0.82, 'rgba(16, 8, 44, 0.18)');
  limbGrad.addColorStop(1, 'rgba(16, 8, 44, 0.55)');
  ctx.fillStyle = limbGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);

  var specGrad = ctx.createRadialGradient(c.x - coreR * 0.38, c.y - coreR * 0.42, coreR * 0.04, c.x - coreR * 0.38, c.y - coreR * 0.42, coreR * 0.58);
  specGrad.addColorStop(0, 'rgba(255, 240, 248, 0.55)');
  specGrad.addColorStop(1, 'rgba(255, 240, 248, 0)');
  ctx.fillStyle = specGrad;
  ctx.fillRect(c.x - coreR, c.y - coreR, coreR * 2, coreR * 2);
  ctx.beginPath();
  ctx.ellipse(c.x - coreR * 0.36, c.y - coreR * 0.4, coreR * 0.2, coreR * 0.1, -0.6, 0, TAU);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
  ctx.fill();
  ctx.restore();

  var rimGrad = ctx.createLinearGradient(c.x - coreR, c.y - coreR, c.x + coreR, c.y + coreR);
  rimGrad.addColorStop(0, 'rgba(255, 205, 228, 0.85)');
  rimGrad.addColorStop(0.45, 'rgba(199, 160, 255, 0.45)');
  rimGrad.addColorStop(1, 'rgba(130, 160, 255, 0.18)');
  ctx.beginPath();
  ctx.arc(c.x, c.y, coreR, 0, TAU);
  ctx.strokeStyle = rimGrad;
  ctx.lineWidth = Math.max(1.4, u * 0.005);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(c.x, c.y, coreR * 0.99, Math.PI * 0.15, Math.PI * 0.75);
  ctx.strokeStyle = 'rgba(255, 165, 200, 0.28)';
  ctx.lineWidth = Math.max(2, coreR * 0.05);
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.lineCap = 'butt';
  ctx.restore();
  }

  if (moonFront) drawMoon();

  // debris pickups (round = collect): salvage drifting on a fixed orbit line,
  // turning slowly in place. Cyan and steel only — orange stays the hazard
  // colour — with a soft additive glow so a pickup never reads as a rock.
  var orbR = Math.max(8, u * 0.028);
  for (var obi = 0; obi < orbs.length; obi += 1) {
    var orb = orbs[obi];
    if (orb.taken) continue;
    var p = ringPos(orb.angle + attractSpin, orb.ring);
    var pulse = phase === 'paused' ? 1 : 1 + 0.07 * Math.sin(now / 650 + orb.seed * 3.1);
    var spin = orb.seed + (phase === 'paused' ? 0 : now / 700);
    var debrisKey = 'debris_' + DEBRIS_KEYS[(orb.variant || 0) % DEBRIS_KEYS.length];
    if (spriteReady(debrisKey)) {
      var debrisH = orbR * 3.8;
      var debrisSpin = orb.seed + (phase === 'paused' ? 0 : (orb.drift || 0) * now);
      ctx.save();
      // soft glow, faded to nothing at the rim: a flat disc reads as a puck
      var debrisGlowR = orbR * 2.4 * pulse;
      var debrisGlow = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, debrisGlowR);
      debrisGlow.addColorStop(0, 'rgba(103, 232, 249, 0.26)');
      debrisGlow.addColorStop(0.45, 'rgba(94, 234, 212, 0.10)');
      debrisGlow.addColorStop(1, 'rgba(94, 234, 212, 0)');
      ctx.beginPath();
      ctx.arc(p.x, p.y, debrisGlowR, 0, TAU);
      ctx.fillStyle = debrisGlow;
      ctx.fill();
      ctx.globalCompositeOperation = 'lighter';
      ctx.translate(p.x, p.y);
      ctx.rotate(debrisSpin);
      drawSprite(debrisKey, 0, 0, debrisH, 'height');
      ctx.restore();
      continue;
    }
    if (spriteReady('cell')) {
      var cellH = orbR * 3.1;
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, orbR * 1.9 * pulse, 0, TAU);
      ctx.fillStyle = 'rgba(94, 234, 212, 0.14)';
      ctx.fill();
      ctx.translate(p.x, p.y);
      ctx.rotate(spin);
      drawSprite('cell', 0, 0, cellH, 'height');
      ctx.restore();
      continue;
    }
    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, orbR * 1.9 * pulse, 0, TAU);
    ctx.fillStyle = 'rgba(94, 234, 212, 0.14)';
    ctx.fill();
    var orbGrad = ctx.createRadialGradient(p.x - orbR * 0.3, p.y - orbR * 0.3, orbR * 0.1, p.x, p.y, orbR * 1.05);
    orbGrad.addColorStop(0, '#ffffff');
    orbGrad.addColorStop(0.35, '#d9f6ff');
    orbGrad.addColorStop(0.65, '#67e8f9');
    orbGrad.addColorStop(1, '#0e7490');
    ctx.beginPath();
    ctx.arc(p.x, p.y, orbR * pulse, 0, TAU);
    ctx.fillStyle = orbGrad;
    ctx.shadowColor = 'rgba(103, 232, 249, 0.8)';
    ctx.shadowBlur = 8;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(165, 243, 252, 0.85)';
    ctx.lineWidth = 1.6;
    for (var ok = 0; ok < 6; ok += 1) {
      var oa = spin + (ok * Math.PI) / 3;
      ctx.beginPath();
      ctx.moveTo(p.x + Math.cos(oa) * orbR * 0.55, p.y + Math.sin(oa) * orbR * 0.55);
      ctx.lineTo(p.x + Math.cos(oa) * orbR * 1.55 * pulse, p.y + Math.sin(oa) * orbR * 1.55 * pulse);
      ctx.stroke();
    }
    ctx.beginPath();
    for (var hk = 0; hk < 6; hk += 1) {
      var ha = spin * 0.8 + (hk * TAU) / 6;
      var hx = p.x + Math.cos(ha) * orbR * 1.55 * pulse;
      var hy = p.y + Math.sin(ha) * orbR * 1.55 * pulse;
      if (hk === 0) ctx.moveTo(hx, hy); else ctx.lineTo(hx, hy);
    }
    ctx.closePath();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.75)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    for (var sk = 0; sk < 3; sk += 1) {
      var sa = spin * 1.6 + (sk * TAU) / 3;
      ctx.beginPath();
      ctx.arc(p.x + Math.cos(sa) * orbR * 1.9 * pulse, p.y + Math.sin(sa) * orbR * 1.9 * pulse, Math.max(1.2, orbR * 0.12), 0, TAU);
      ctx.fillStyle = '#a5f3fc';
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, orbR * 1.38 * pulse, 0, TAU);
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([3, 4]);
    ctx.lineDashOffset = phase === 'paused' ? 0 : -now / 50;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(p.x, p.y, orbR * 0.42 * pulse, 0, TAU);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(p.x - orbR * 0.32, p.y - orbR * 0.36, orbR * 0.22, orbR * 0.11, -0.6, 0, TAU);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.fill();
    ctx.restore();
  }

  // asteroid rocks (hazard), irregular and tumbling
  for (var rki = 0; rki < shards.length; rki += 1) {
    var shard = shards[rki];
    var rp = ringPos(shard.angle + attractSpin, shard.ring);
    var sizePx = Math.max(10, u * 0.046) * shard.sizeFactor;
    var seedBase = shard.angle * 12.9898 + shard.ring * 78.233 + shard.sizeFactor * 37.719;
    function randFor(base, n) {
      var x = Math.sin(base * 91.17 + n * 127.1 + 311.7) * 43758.5453;
      return x - Math.floor(x);
    }
    var tumbleDir = randFor(seedBase, 21) < 0.5 ? -1 : 1;
    var tumble = randFor(seedBase, 22) * TAU + (now / 6600) * tumbleDir;
    if (spriteReady('rock')) {
      var rockD = sizePx * 1.72;
      ctx.save();
      ctx.translate(rp.x, rp.y);
      ctx.rotate(tumble);
      if (shard.close) {
        ctx.shadowColor = 'rgba(226, 120, 62, 0.62)';
        ctx.shadowBlur = 12;
      }
      drawSprite('rock', 0, 0, rockD, 'width');
      // the texture turns, the light does not: undo the tumble, then lay a
      // fixed terminator and highlight over the disc in screen-aligned space
      ctx.rotate(-tumble);
      ctx.beginPath();
      ctx.arc(0, 0, rockD * 0.5, 0, TAU);
      ctx.clip();
      var rockLit = ctx.createLinearGradient(-rockD * 0.42, -rockD * 0.46, rockD * 0.36, rockD * 0.40);
      // dimmed and cooled one step, so the only bright warm thing on the
      // field is the player's own hull
      rockLit.addColorStop(0, 'rgba(212,204,220,1)');
      rockLit.addColorStop(0.55, 'rgba(164,154,176,1)');
      rockLit.addColorStop(1, 'rgba(86,80,106,1)');
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = rockLit;
      ctx.fillRect(-rockD, -rockD, rockD * 2, rockD * 2);
      var rockHi = ctx.createRadialGradient(-rockD * 0.20, -rockD * 0.24, 0, -rockD * 0.20, -rockD * 0.24, rockD * 0.52);
      rockHi.addColorStop(0, 'rgba(255,242,224,0.20)');
      rockHi.addColorStop(1, 'rgba(255,242,224,0)');
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = rockHi;
      ctx.fillRect(-rockD, -rockD, rockD * 2, rockD * 2);
      ctx.restore();
      continue;
    }
    var verts = [];
    for (var vk = 0; vk < 7; vk += 1) {
      var va = (vk * TAU) / 7 + (randFor(seedBase, vk + 1) - 0.5) * 0.22;
      var vr = sizePx * (0.66 + randFor(seedBase, vk + 8) * 0.14);
      verts.push({ x: rp.x + Math.cos(va) * vr, y: rp.y + Math.sin(va) * vr });
    }
    function traceRock(vs) {
      ctx.beginPath();
      ctx.moveTo((vs[0].x + vs[6].x) / 2, (vs[0].y + vs[6].y) / 2);
      for (var tk = 0; tk < 7; tk += 1) {
        var cur = vs[tk];
        var nxt = vs[(tk + 1) % 7];
        ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + nxt.x) / 2, (cur.y + nxt.y) / 2);
      }
      ctx.closePath();
    }
    ctx.save();
    ctx.translate(rp.x, rp.y);
    ctx.rotate(tumble);
    ctx.translate(-rp.x, -rp.y);
    traceRock(verts);
    var rockLightLocal = {
      x: rp.x + -sizePx * 0.32 * Math.cos(tumble) + -sizePx * 0.32 * Math.sin(tumble),
      y: rp.y + sizePx * 0.32 * Math.sin(tumble) + -sizePx * 0.32 * Math.cos(tumble)
    };
    var rockGrad = ctx.createRadialGradient(rockLightLocal.x, rockLightLocal.y, sizePx * 0.12, rp.x, rp.y, sizePx * 0.98);
    if (shard.close) {
      rockGrad.addColorStop(0, '#dcb894');
      rockGrad.addColorStop(0.55, '#96705a');
      rockGrad.addColorStop(1, '#452620');
    } else {
      rockGrad.addColorStop(0, '#c2a184');
      rockGrad.addColorStop(0.55, '#7c6453');
      rockGrad.addColorStop(1, '#382820');
    }
    ctx.fillStyle = rockGrad;
    ctx.shadowColor = shard.close ? 'rgba(255, 120, 50, 0.85)' : 'rgba(255, 90, 40, 0.6)';
    ctx.shadowBlur = shard.close ? 16 : 10;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = shard.close ? '#ffb35c' : '#ff6b4a';
    ctx.lineWidth = Math.max(2, sizePx * 0.14);
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.save();
    traceRock(verts);
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(rp.x - sizePx * 0.55, rp.y - sizePx * 0.45);
    ctx.lineTo(rp.x + sizePx * 0.05, rp.y - sizePx * 0.6);
    ctx.lineTo(rp.x + sizePx * 0.1, rp.y + sizePx * 0.05);
    ctx.lineTo(rp.x - sizePx * 0.35, rp.y + sizePx * 0.1);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(rp.x + sizePx * 0.1, rp.y + sizePx * 0.05);
    ctx.lineTo(rp.x + sizePx * 0.65, rp.y - sizePx * 0.15);
    ctx.lineTo(rp.x + sizePx * 0.45, rp.y + sizePx * 0.6);
    ctx.lineTo(rp.x - sizePx * 0.1, rp.y + sizePx * 0.55);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(rp.x - sizePx * 0.35, rp.y + sizePx * 0.1);
    ctx.lineTo(rp.x + sizePx * 0.1, rp.y + sizePx * 0.05);
    ctx.lineTo(rp.x + sizePx * 0.45, rp.y + sizePx * 0.6);
    ctx.moveTo(rp.x + sizePx * 0.05, rp.y - sizePx * 0.6);
    ctx.lineTo(rp.x + sizePx * 0.1, rp.y + sizePx * 0.05);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.beginPath();
    ctx.moveTo(rp.x - sizePx * 0.55, rp.y - sizePx * 0.45);
    ctx.lineTo(rp.x + sizePx * 0.05, rp.y - sizePx * 0.6);
    ctx.stroke();
    for (var ci = 0; ci < 3; ci += 1) {
      var ca = randFor(seedBase, 30 + ci * 2) * TAU;
      var cd = sizePx * (0.18 + randFor(seedBase, 31 + ci * 2) * 0.34);
      var cx2 = rp.x + Math.cos(ca) * cd;
      var cy2 = rp.y + Math.sin(ca) * cd;
      var cr = sizePx * (0.11 + randFor(seedBase, 32 + ci * 2) * 0.09);
      ctx.beginPath();
      ctx.ellipse(cx2, cy2, cr, cr * 0.8, ca, 0, TAU);
      ctx.fillStyle = 'rgba(38, 22, 14, 0.55)';
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(cx2, cy2, cr, cr * 0.8, ca, Math.PI * 1.05, Math.PI * 1.85);
      ctx.strokeStyle = 'rgba(255,232,200,0.4)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.strokeStyle = shard.close ? 'rgba(255,140,60,0.8)' : 'rgba(255,140,60,0.4)';
    ctx.lineWidth = 1.1;
    for (var li = 0; li < 2; li += 1) {
      var la = randFor(seedBase, 40 + li * 3) * TAU;
      var lx = rp.x + Math.cos(la) * sizePx * 0.3;
      var ly = rp.y + Math.sin(la) * sizePx * 0.3;
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(lx + Math.cos(la + 0.9) * sizePx * 0.35, ly + Math.sin(la + 0.9) * sizePx * 0.35);
      ctx.lineTo(lx + Math.cos(la + 1.7) * sizePx * 0.55, ly + Math.sin(la + 1.7) * sizePx * 0.55);
      ctx.stroke();
    }
    ctx.restore();
    ctx.restore();
  }

  // fusion plasma exhaust trail along its ring (also visible in the ready
  // frame); it strengthens as the pickup streak grows
  if (probeAlive) {
    var tr = lerp(innerRadius(), outerRadius(), ringFrac);
    var trailBoost = 1 + Math.min(0.85, streak * 0.09);
    ctx.save();
    for (var ti = 9; ti >= 1; ti -= 1) {
      var ta = probeAngle + attractSpin - ti * 0.11;
      ctx.beginPath();
      ctx.arc(c.x, c.y, tr, ta, ta + 0.11);
      ctx.strokeStyle = 'rgba(120, 230, 255, ' + Math.min(0.85, 0.5 * (1 - ti / 10) * trailBoost) + ')';
      ctx.lineWidth = Math.max(2, u * 0.01) * Math.min(1.35, Math.sqrt(trailBoost));
      ctx.stroke();
      if (ti % 3 === 0) {
        var sparkA = ta + 0.045;
        ctx.beginPath();
        ctx.arc(c.x + Math.cos(sparkA) * tr, c.y + Math.sin(sparkA) * tr, Math.max(1.2, u * 0.005), 0, TAU);
        ctx.fillStyle = 'rgba(180, 240, 255, 0.7)';
        ctx.fill();
      }
    }
    ctx.restore();
  }

  for (var pai = 0; pai < particles.length; pai += 1) {
    var pp = particles[pai];
    var alpha = clamp(pp.life / pp.maxLife, 0, 1);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = pp.color;
    ctx.beginPath();
    ctx.arc(pp.x, pp.y, pp.size, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  // ship breakup debris, tumbling away from the crash point
  for (var dbi = 0; dbi < debris.length; dbi += 1) {
    var dd = debris[dbi];
    var dalpha = clamp(dd.life / dd.maxLife, 0, 1);
    ctx.save();
    ctx.globalAlpha = dalpha;
    ctx.translate(dd.x, dd.y);
    ctx.rotate(dd.rot);
    ctx.beginPath();
    ctx.moveTo(dd.size, 0);
    ctx.lineTo(-dd.size * 0.7, dd.size * 0.55);
    ctx.lineTo(-dd.size * 0.4, -dd.size * 0.6);
    ctx.closePath();
    ctx.fillStyle = dd.color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.8)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // the four chunks the hull breaks into, flying apart for a beat
  for (var wci = 0; wci < wreckChunks.length; wci += 1) {
    var wch = wreckChunks[wci];
    var wcalpha = clamp(wch.life / wch.maxLife, 0, 1);
    drawShipChunk(wch.variant, wch.index, wch.x, wch.y, probeRadius() * 3.4, wch.rot, wcalpha);
  }

  // probe: small ship oriented along the orbit tangent, engine flame behind
  if (probeAlive) {
    var dispA = probeAngle + attractSpin;
    var sp2 = posAt(dispA, ringFrac);
    var pr = probeRadius();
    var tx = -Math.sin(dispA);
    var ty = Math.cos(dispA);
    var rx = Math.cos(dispA);
    var ry = Math.sin(dispA);
    function at(along, side) { return { x: sp2.x + tx * along + rx * side, y: sp2.y + ty * along + ry * side }; }
    if (shipReady(shipVariant)) {
      // the art points up, so rotate(dispA + PI) sends the image's up axis
      // along travel; every hull is padded square, so one size fits all three
      drawEngineTrail(sp2, tx, ty, pr, thrusterPulse(now), now);
      // cosmetic motion only: a bank into a lane change, a soft float on the
      // ring, and the pulsing exhaust above. The drawn size stays pr * 2.9 and
      // the bank only ever squashes the hull, so the silhouette never grows.
      var bankDir = flipTo > flipFrom ? 1 : -1;
      var bank = flipT < 1 ? Math.sin(Math.PI * flipT) * bankDir : 0;
      var bob = phase === 'paused' ? 0 : Math.sin(now / 640 + 0.6) * pr * 0.05;
      ctx.save();
      ctx.translate(sp2.x + rx * bob, sp2.y + ry * bob);
      ctx.rotate(dispA + Math.PI + bank * 0.18);
      ctx.scale(1 - 0.10 * Math.abs(bank), 1);
      drawSprite(shipKey(shipVariant), 0, 0, pr * 2.9, 'height');
      ctx.restore();
    } else if (spriteReady('ship')) {
      // the art points up, so the sprite needs a quarter turn on top of the
      // tangent: rotate(dispA + PI) sends the image's up axis along travel
      var sFlicker = thrusterPulse(now);
      var sTail = at(-pr * 1.05, 0);
      var sTip = at(-pr * (1.05 + 0.75 * sFlicker), 0);
      var sL = at(-pr * 1.05, pr * 0.34);
      var sR = at(-pr * 1.05, -pr * 0.34);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(sTip.x, sTip.y);
      ctx.lineTo(sL.x, sL.y);
      ctx.lineTo(sR.x, sR.y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(251, 146, 60, 0.9)';
      ctx.shadowColor = 'rgba(251, 146, 60, 0.8)';
      ctx.shadowBlur = 10;
      ctx.fill();
      ctx.restore();
      var shipH = pr * 2.73;
      ctx.save();
      ctx.translate(sp2.x, sp2.y);
      ctx.rotate(dispA + Math.PI);
      drawSprite('ship', 0, -pr * 0.185, shipH, 'height');
      ctx.restore();
    } else {
    var flicker = phase === 'paused' ? 0.9 : 0.85 + 0.3 * Math.sin(now / 45);
    ctx.save();
    var flameTail = at(-pr * 1.05, 0);
    var flameTip = at(-pr * (1.05 + 0.75 * flicker), 0);
    var flameL = at(-pr * 1.05, pr * 0.34);
    var flameR = at(-pr * 1.05, -pr * 0.34);
    ctx.beginPath();
    ctx.moveTo(flameTip.x, flameTip.y);
    ctx.lineTo(flameL.x, flameL.y);
    ctx.lineTo(flameR.x, flameR.y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(251, 146, 60, 0.9)';
    ctx.shadowColor = 'rgba(251, 146, 60, 0.8)';
    ctx.shadowBlur = 10;
    ctx.fill();
    var innerTip = at(-pr * (1.05 + 0.45 * flicker), 0);
    var innerL = at(-pr * 1.05, pr * 0.18);
    var innerR = at(-pr * 1.05, -pr * 0.18);
    ctx.beginPath();
    ctx.moveTo(innerTip.x, innerTip.y);
    ctx.lineTo(innerL.x, innerL.y);
    ctx.lineTo(innerR.x, innerR.y);
    ctx.closePath();
    ctx.fillStyle = '#fde68a';
    ctx.fill();
    var coreTip = at(-pr * (1.05 + 0.22 * flicker), 0);
    var coreL = at(-pr * 1.05, pr * 0.08);
    var coreR2 = at(-pr * 1.05, -pr * 0.08);
    ctx.beginPath();
    ctx.moveTo(coreTip.x, coreTip.y);
    ctx.lineTo(coreL.x, coreL.y);
    ctx.lineTo(coreR2.x, coreR2.y);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.shadowBlur = 0;
    var nozA = at(-pr * 0.78, -pr * 0.24);
    var nozB = at(-pr * 0.78, pr * 0.24);
    var nozC = at(-pr * 1.14, pr * 0.38);
    var nozD = at(-pr * 1.14, -pr * 0.38);
    ctx.beginPath();
    ctx.moveTo(nozA.x, nozA.y);
    ctx.lineTo(nozB.x, nozB.y);
    ctx.lineTo(nozC.x, nozC.y);
    ctx.lineTo(nozD.x, nozD.y);
    ctx.closePath();
    ctx.fillStyle = '#263449';
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.4;
    ctx.fill();
    ctx.stroke();
    function wingPoly(side) {
      return [
        at(pr * 0.38, side * pr * 0.3),
        at(-pr * 0.42, side * pr * 1.02),
        at(-pr * 1.08, side * pr * 1.3),
        at(-pr * 1.12, side * pr * 0.74),
        at(-pr * 0.52, side * pr * 0.34)
      ];
    }
    [1, -1].forEach(function (side) {
      var wp = wingPoly(side);
      ctx.beginPath();
      ctx.moveTo(wp[0].x, wp[0].y);
      for (var wi = 1; wi < wp.length; wi += 1) ctx.lineTo(wp[wi].x, wp[wi].y);
      ctx.closePath();
      ctx.fillStyle = '#7d94b4';
      ctx.strokeStyle = '#1e3a5f';
      ctx.lineWidth = 1.8;
      ctx.lineJoin = 'round';
      ctx.fill();
      ctx.stroke();
      var finRoot = at(-pr * 0.55, side * pr * 0.28);
      var finTip = at(-pr * 1.38, side * pr * 0.66);
      var finRear = at(-pr * 1.3, side * pr * 0.16);
      ctx.beginPath();
      ctx.moveTo(finRoot.x, finRoot.y);
      ctx.lineTo(finTip.x, finTip.y);
      ctx.lineTo(finRear.x, finRear.y);
      ctx.closePath();
      ctx.fillStyle = '#f59e0b';
      ctx.fill();
      ctx.stroke();
    });
    var nose = at(pr * 1.55, 0);
    var shoulderR = at(pr * 0.55, pr * 0.46);
    var tailR = at(-pr * 1.16, pr * 0.28);
    var tailC = at(-pr * 1.18, 0);
    var tailL = at(-pr * 1.16, -pr * 0.28);
    var shoulderL = at(pr * 0.55, -pr * 0.46);
    var ctrlNoseR = at(pr * 1.18, pr * 0.36);
    var ctrlSideR = at(-pr * 0.15, pr * 0.52);
    var ctrlNoseL = at(pr * 1.18, -pr * 0.36);
    var ctrlSideL = at(-pr * 0.15, -pr * 0.52);
    ctx.beginPath();
    ctx.moveTo(nose.x, nose.y);
    ctx.quadraticCurveTo(ctrlNoseR.x, ctrlNoseR.y, shoulderR.x, shoulderR.y);
    ctx.quadraticCurveTo(ctrlSideR.x, ctrlSideR.y, tailR.x, tailR.y);
    ctx.lineTo(tailC.x, tailC.y);
    ctx.lineTo(tailL.x, tailL.y);
    ctx.quadraticCurveTo(ctrlSideL.x, ctrlSideL.y, shoulderL.x, shoulderL.y);
    ctx.quadraticCurveTo(ctrlNoseL.x, ctrlNoseL.y, nose.x, nose.y);
    ctx.closePath();
    var hullGrad = ctx.createLinearGradient(nose.x, nose.y, tailC.x, tailC.y);
    hullGrad.addColorStop(0, '#ffffff');
    hullGrad.addColorStop(0.55, '#e8eef7');
    hullGrad.addColorStop(1, '#9fb4cc');
    ctx.fillStyle = hullGrad;
    ctx.shadowColor = 'rgba(160, 220, 255, 0.85)';
    ctx.shadowBlur = 14;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = '#1e3a5f';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    ctx.save();
    ctx.clip();
    var hullLight = ctx.createLinearGradient(sp2.x - pr * 1.4, sp2.y - pr * 1.4, sp2.x + pr * 1.4, sp2.y + pr * 1.4);
    hullLight.addColorStop(0, 'rgba(255,255,255,0.20)');
    hullLight.addColorStop(0.5, 'rgba(255,255,255,0)');
    hullLight.addColorStop(1, 'rgba(8,18,38,0.20)');
    ctx.fillStyle = hullLight;
    ctx.fillRect(sp2.x - pr * 2, sp2.y - pr * 2, pr * 4, pr * 4);
    ctx.restore();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = Math.max(2, pr * 0.17);
    ctx.lineCap = 'round';
    var stripeRootR = at(pr * 0.3, pr * 0.38);
    var stripeTipR = at(-pr * 0.98, pr * 1.22);
    var stripeRootL = at(pr * 0.3, -pr * 0.38);
    var stripeTipL = at(-pr * 0.98, -pr * 1.22);
    ctx.beginPath();
    ctx.moveTo(stripeRootR.x, stripeRootR.y);
    ctx.lineTo(stripeTipR.x, stripeTipR.y);
    ctx.moveTo(stripeRootL.x, stripeRootL.y);
    ctx.lineTo(stripeTipL.x, stripeTipL.y);
    ctx.stroke();
    ctx.lineCap = 'butt';
    var bandTop = at(pr * 1.22, pr * 0.27);
    var bandBot = at(pr * 1.22, -pr * 0.27);
    ctx.beginPath();
    ctx.moveTo(bandTop.x, bandTop.y);
    ctx.lineTo(bandBot.x, bandBot.y);
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.55)';
    ctx.lineWidth = Math.max(1.6, pr * 0.14);
    ctx.stroke();
    var wingTipR = at(-pr * 1.02, pr * 1.14);
    var wingTipL = at(-pr * 1.02, -pr * 1.14);
    var blink = phase === 'paused' ? 0.7 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(now / 260));
    ctx.fillStyle = 'rgba(125, 240, 212, ' + blink + ')';
    ctx.beginPath();
    ctx.arc(wingTipR.x, wingTipR.y, Math.max(1.6, pr * 0.14), 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 120, 140, ' + (1 - blink * 0.6) + ')';
    ctx.beginPath();
    ctx.arc(wingTipL.x, wingTipL.y, Math.max(1.6, pr * 0.14), 0, TAU);
    ctx.fill();
    var cockpit = at(pr * 0.52, 0);
    ctx.save();
    ctx.translate(cockpit.x, cockpit.y);
    ctx.rotate(Math.atan2(ty, tx));
    ctx.beginPath();
    ctx.ellipse(0, 0, pr * 0.6, pr * 0.34, 0, 0, TAU);
    var cockGrad = ctx.createLinearGradient(-pr * 0.6, 0, pr * 0.6, 0);
    cockGrad.addColorStop(0, '#083344');
    cockGrad.addColorStop(0.6, '#0e7490');
    cockGrad.addColorStop(1, '#67e8f9');
    ctx.fillStyle = cockGrad;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(pr * 0.18, -pr * 0.1, pr * 0.22, pr * 0.1, -0.4, 0, TAU);
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fill();
    ctx.restore();
    ctx.restore();
    }
  }

  var fontSize = Math.max(13, u * 0.045);
  ctx.save();
  ctx.font = '800 ' + fontSize + 'px "IBM Plex Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  for (var fi = 0; fi < floaters.length; fi += 1) {
    var fl = floaters[fi];
    // Hold full strength until the last third so the outline never reads as
    // mud over busy art, then fade.
    ctx.globalAlpha = clamp(fl.life / (fl.maxLife * 0.66), 0, 1);
    // Dark outline first: the text has to read over rocks, cells and the ring.
    ctx.lineWidth = Math.max(2.5, fontSize * 0.18);
    ctx.strokeStyle = 'rgba(3, 8, 16, 0.92)';
    ctx.strokeText(fl.text, fl.x, fl.y);
    ctx.fillStyle = fl.color;
    ctx.fillText(fl.text, fl.x, fl.y);
  }
  ctx.restore();

  if (!vignetteGradient) {
    vignetteGradient = ctx.createRadialGradient(c.x, c.y, Math.min(viewW, viewH) * 0.35, c.x, c.y, Math.max(viewW, viewH) * 0.78);
    vignetteGradient.addColorStop(0, 'rgba(0,0,0,0)');
    vignetteGradient.addColorStop(1, 'rgba(0,0,0,0.4)');
  }
  ctx.fillStyle = vignetteGradient;
  ctx.fillRect(0, 0, viewW, viewH);
  ctx.restore();
  if (flashT > 0) {
    // Edge-only vignette: the middle of the frame stays clear so the player can
    // still read what hit them. Quadratic fade, gone in under 0.4s.
    var ft = Math.min(1, flashT / 0.38);
    var fa = ft * ft * 0.95;
    var edgeInner = Math.min(viewW, viewH) * 0.46;
    var edgeOuter = Math.hypot(viewW, viewH) * 0.5;
    var fg = ctx.createRadialGradient(c.x, c.y, edgeInner, c.x, c.y, edgeOuter);
    fg.addColorStop(0, 'rgba(255, 60, 60, 0)');
    fg.addColorStop(0.55, 'rgba(255, 45, 45, ' + (fa * 0.35).toFixed(3) + ')');
    fg.addColorStop(1, 'rgba(255, 30, 30, ' + fa.toFixed(3) + ')');
    ctx.fillStyle = fg;
    ctx.fillRect(0, 0, viewW, viewH);
  }
}

// ---- sizing: measured container is the single coordinate authority ----
function resize() {
  var w = container.clientWidth;
  var h = container.clientHeight;
  if (w < 10 || h < 10) return;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  viewW = w;
  viewH = h;
  bgGradient = null;
  vignetteGradient = null;
  render();
  updatePortraitGate();
}
var resizeObserver = null;
try {
  resizeObserver = new ResizeObserver(function () { resize(); });
  resizeObserver.observe(container);
} catch (e) {
  window.addEventListener('resize', resize);
}

// ---- portrait gate ----
// Ringfall is a portrait game. itch's HTML5 player sizes the frame from the
// project's embed settings, so on a phone it can hand us a landscape frame
// (640x360 by default). Rather than let the run play sideways, take the frame
// fullscreen and ask for a portrait lock on the first tap, and while the frame
// is still landscape on a phone hold the run behind a short prompt.
var gateTapped = false;
var gateDismissed = false;
var portraitGateEl = document.getElementById('portraitGate');
var portraitGateNote = document.getElementById('portraitGateNote');
var portraitGateBtn = document.getElementById('portraitGateBtn');

function phoneLike() {
  try {
    var coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    var touch = (navigator.maxTouchPoints || 0) > 0;
    var sc = window.screen || {};
    var sw = sc.width || 0;
    var sh = sc.height || 0;
    var minSide = sw && sh ? Math.min(sw, sh) : 0;
    return (coarse || touch) && minSide > 0 && minSide <= 820;
  } catch (e) { return false; }
}
function deviceUpright() {
  try {
    var o = window.screen && window.screen.orientation;
    if (o && o.type) return o.type.indexOf('portrait') === 0;
  } catch (e) {}
  var sc = window.screen || {};
  return (sc.height || 0) >= (sc.width || 0);
}
function inFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}
function fullscreenAvailable() {
  return !!(container.requestFullscreen || container.webkitRequestFullscreen);
}
function tryPortraitFullscreen() {
  if (inFullscreen()) return;
  var req = container.requestFullscreen || container.webkitRequestFullscreen;
  if (!req) return;
  try {
    var p = req.call(container, { navigationUI: 'hide' });
    if (p && p.then) {
      p.then(function () {
        try {
          var o = window.screen && window.screen.orientation;
          if (o && o.lock) {
            var lp = o.lock('portrait');
            if (lp && lp['catch']) lp['catch'](function () {});
          }
        } catch (e) {}
      })['catch'](function () {});
    }
  } catch (e) {}
}
function updatePortraitGate() {
  if (!portraitGateEl) return;
  var show = !gateDismissed && phoneLike() && viewW > viewH;
  if (show) {
    var upright = deviceUpright();
    var canFullscreen = fullscreenAvailable();
    var note;
    var label;
    if (canFullscreen) {
      note = upright ? 'Tap to play upright, fullscreen.' : 'Turn your phone upright to play.';
      label = 'FULLSCREEN';
    } else {
      // iPhone Safari has no element fullscreen, so there is nothing to rotate
      // the frame with. Say so plainly and leave a way through.
      note = 'Ringfall is a portrait game. This browser will not rotate the frame.';
      label = 'PLAY ANYWAY';
    }
    if (portraitGateNote && portraitGateNote.textContent !== note) portraitGateNote.textContent = note;
    if (portraitGateBtn) {
      if (portraitGateBtn.textContent !== label) portraitGateBtn.textContent = label;
      portraitGateBtn.style.display = '';
    }
    if (phase === 'playing') pauseGame();
  }
  portraitGateEl.style.display = show ? 'flex' : 'none';
}
window.addEventListener('orientationchange', updatePortraitGate);
document.addEventListener('fullscreenchange', updatePortraitGate);
document.addEventListener('webkitfullscreenchange', updatePortraitGate);
try {
  if (window.screen && window.screen.orientation && window.screen.orientation.addEventListener) {
    window.screen.orientation.addEventListener('change', updatePortraitGate);
  }
} catch (e) {}

// ---- input ----
function primaryAction() {
  ensureAudio();
  if (phase === 'ready') startGame();
  else if (phase === 'playing') flip();
  else if (phase === 'lost' && performance.now() - crashAt > RESTART_LOCKOUT_MS) restartRun();
}
function onPointerDown(event) {
  var target = event.target;
  if (target && target.closest && target.closest('[data-action]')) return;
  event.preventDefault();
  if (portraitGateEl && portraitGateEl.style.display !== 'none') {
    if (fullscreenAvailable()) tryPortraitFullscreen();
    else gateDismissed = true;
    updatePortraitGate();
    return;
  }
  if (!gateTapped) {
    gateTapped = true;
    if (phoneLike() && !inFullscreen()) tryPortraitFullscreen();
  }
  primaryAction();
}
function onTouchMove(event) { event.preventDefault(); }
function onContextMenu(event) { event.preventDefault(); }
function onKeyDown(event) {
  var key = event.key;
  if (key === ' ' || key.indexOf('Arrow') === 0) event.preventDefault();
  if (key === 'm' || key === 'M') { toggleMute(); return; }
  if (key === 'r' || key === 'R') { if (phase !== 'ready') restartRun(); return; }
  if (key === 'p' || key === 'P' || key === 'Escape') { togglePause(); return; }
  if (
    key === ' ' ||
    key === 'ArrowUp' || key === 'ArrowDown' ||
    key === 'w' || key === 'W' || key === 's' || key === 'S'
  ) {
    if (phase === 'paused' && key === ' ') { resumeGame(); return; }
    primaryAction();
  }
}
function onVisibilityChange() { if (document.hidden) pauseGame(); }
function onBlur() { pauseGame(); }

container.addEventListener('pointerdown', onPointerDown);
container.addEventListener('touchmove', onTouchMove, { passive: false });
container.addEventListener('contextmenu', onContextMenu);
window.addEventListener('keydown', onKeyDown);
document.addEventListener('visibilitychange', onVisibilityChange);
window.addEventListener('blur', onBlur);

function bindButton(el, handler) {
  if (!el) return;
  el.addEventListener('pointerdown', function (event) { event.stopPropagation(); });
  el.addEventListener('click', function (event) { event.stopPropagation(); handler(); });
}
bindButton(muteBtn, toggleMute);
bindButton(pauseBtn, togglePause);
bindButton(restartBtn, restartRun);
bindButton(document.getElementById('resumeBtn'), resumeGame);
bindButton(document.getElementById('restartFromPauseBtn'), restartRun);
bindButton(document.getElementById('retryBtn'), restartRun);
bindButton(document.getElementById('bootRetryBtn'), function () {
  bootErrorEl.style.display = 'none';
  resize();
  resetWorld('ready');
});
bindButton(portraitGateBtn, function () {
  if (fullscreenAvailable()) {
    tryPortraitFullscreen();
  } else {
    gateDismissed = true;
  }
  updatePortraitGate();
});

// ---- boot: composed ready frame, then the loop ----
resize();
chooseShip();
resetWorld('ready');
portal.loading(100);
portal.loaded();

function frame(now) {
  if (disposed) return;
  var frameDt = (now - lastTime) / 1000;
  lastTime = now;
  if (frameDt > 0.25) frameDt = 0.25;

  if (phase === 'playing') {
    accumulator += Math.min(frameDt, 0.05);
    var steps = 0;
    while (accumulator >= STEP && steps < 12) {
      update(STEP);
      accumulator -= STEP;
      steps += 1;
      if (phase !== 'playing') { accumulator = 0; break; }
    }
    if (accumulator > STEP * 12) accumulator = 0;
  } else if (phase === 'lost') {
    var dt = Math.min(frameDt, 0.05);
    updateParticles(dt);
    updateDebris(dt);
    updateWreck(dt);
    updateFloaters(dt);
    if (!lostUiShown && now - crashAt >= DEATH_REVEAL_MS) revealLost();
  }

  var visDt = Math.min(frameDt, 0.05);
  if (shakeT > 0) shakeT = Math.max(0, shakeT - visDt);
  if (flashT > 0) flashT = Math.max(0, flashT - visDt);
  if (phase !== 'paused') {
    visualTime += visDt;
    if (phase === 'ready') readySpin += 1.35 * visDt;
    moonMean += (TAU / 18) * visDt;
  }

  render();
  raf = requestAnimationFrame(frame);
}
loadSprites();
raf = requestAnimationFrame(frame);

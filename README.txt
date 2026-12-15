RINGFALL - CrazyGames build (Basic Launch, no portal SDK)

FILES
index.html, style.css, game.js, README.txt at the root, plus sprites/ (sixteen
WebP images) and fonts/ (the wordmark typeface). Open index.html to play; the whole
folder is the build, so keep the subfolders next to it.

CONTROLS
- Tap / click anywhere to launch, then tap each time to flip between the
  inner and outer orbit rings.
- Keyboard: Space / ArrowUp / ArrowDown / W / S = flip or launch,
  P or Esc = pause, R = restart, M = mute.
- Collect the drifting debris. Avoid the meteoroids and asteroids. Every
  pickup charges your streak (up to x5). Skim past a rock closely for a graze
  bonus. One hit ends the run. Tap anywhere (after a short lockout) to retry.

NOTES
- This build loads no portal SDK and makes no network requests. Ads are
  not integrated. Sound is synthesised in-browser after the first tap.
- Art: sixteen WebP sprites in sprites/ (planet, rocket, meteor, logo, three
  ship hulls and eight debris pickups), loaded once at start. One hull is
  picked at random per run; all three share the same hitbox and handling. Debris is composited additively
  over the black of the delivered art, so it glows without a cutout pass. Every sprite draw is guarded: if a file is missing
  the game still boots and plays, drawing that element procedurally on
  canvas instead. Setting USE_SPRITES = false at the top of game.js reverts
  the whole build to procedural art.
- Type: Archivo Black, bundled in fonts/ for the wordmark, score and the
  Run over card. Nothing is fetched from a network.
- Best score, last score, best streak, runs and mute setting are saved in
  the browser's localStorage on this device only.
- A crash cuts the ship into four chunks; two of them stay behind as salvage
  on the orbit where it died, collectible like any pickup and capped at eight
  pieces, oldest fading first. Wreckage lives in memory only: closing the page
  clears it.
- Difficulty ramps on score (max at 3,500). First threat after ~2.5s
  grace, gate floor 0.8s at spawn speed, 380ms death reveal before the
  Run over card.

Fonts
-----
fonts/archivo-black-latin.woff2 is Archivo Black (Copyright 2017 The Archivo
Black Project Authors, https://github.com/Omnibus-Type/ArchivoBlack), licensed
under the SIL Open Font License 1.1. The full licence text ships alongside it
as fonts/OFL.txt. It is bundled locally; the game makes no external requests.

RINGFALL — standalone share build (PORTAL = 'none', no portal SDK)

HOW TO PLAY
1. Unzip this file.
2. Open index.html in any phone or desktop browser (Chrome, Safari, Firefox, Edge).
   No account, no server, no install. The game works offline from these files.

CONTROLS
- Tap / click anywhere to launch, then tap each time to flip between the
  inner and outer orbit rings.
- Keyboard: Space / ArrowUp / ArrowDown / W / S = flip or launch,
  P or Esc = pause, R = restart, M = mute.
- Dodge the tumbling asteroid rocks. Grab the blue-white fusion fuel orbs
  to charge your streak (up to x5) and strengthen your plasma trail.
  Skim past a rock closely for a graze bonus. One hit ends the run.
  Tap anywhere (after a short lockout) or RETRY to restart instantly.

NOTES
- Everything is drawn in code on a canvas: glossy swirled planet, close
  elliptical moon, ship, asteroid rocks and fusion fuel orbs. No image,
  sprite, music or font files are loaded; sound is synthesized in-browser
  after your first tap.
- Best score, last score, best streak, runs and mute setting are saved in
  the browser's localStorage on this device only.
- Difficulty now ramps on score (top speed/density at 3,500 points),
  not on elapsed time. The first threat arrives after ~2.5 seconds of
  grace, gates never spawn closer than 0.8s apart at spawn speed
  (~0.70s realized minimum), and on a crash the ship breakup shows for
  ~380ms before the Run over card appears.
- This is the generic no-SDK share build. Portal submissions (CrazyGames,
  GamePix) need separate packages with exactly one portal SDK each; that
  is a later, separate job.
- Files: index.html, style.css, game.js, README.txt. No network requests.

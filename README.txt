RINGFALL - CrazyGames build (Basic Launch, no portal SDK)

FILES AT ZIP ROOT
index.html, style.css, game.js, README.txt. Open index.html to play.

CONTROLS
- Tap / click anywhere to launch, then tap each time to flip between the
  inner and outer orbit rings.
- Keyboard: Space / ArrowUp / ArrowDown / W / S = flip or launch,
  P or Esc = pause, R = restart, M = mute.
- Dodge the tumbling asteroid rocks. Grab fusion fuel orbs to charge your
  streak (up to x5). Skim past a rock closely for a graze bonus.
  One hit ends the run. Tap anywhere (after a short lockout) or RETRY.

NOTES
- This build loads no portal SDK and makes no network requests. Ads are
  not integrated. All art is drawn in code on canvas; sound is synthesised
  in-browser after the first tap. No image, sprite, music or font files.
- Best score, last score, best streak, runs and mute setting are saved in
  the browser's localStorage on this device only.
- Difficulty ramps on score (max at 3,500). First threat after ~2.5s
  grace, gate floor 0.8s at spawn speed, 380ms death reveal before the
  Run over card.

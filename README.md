# Focus Bubbles ⏱️🫧

A simple study and work timer. Set a duration (for example 20 minutes), press **Start**, and when the timer finishes a **bubble** appears in the *Today* section. More bubbles means more focused work done.

## Features
- Task name with quick chips (Study, Work, Reading, plus your recent tasks)
- Duration presets (10/15/20/25/45/60 min) or a custom value up to 240 min
- Circular progress timer with Start / Pause / Resume / Reset
- Each finished session becomes a bubble. Bubble size depends on minutes, and each task gets its own color
- Today total and a per-task breakdown
- *Earlier* section with the last 14 days and a 7-day total
- Tap a bubble to see details or delete it
- Chime and vibration when a session finishes, plus a notification if the tab is in the background
- Survives refresh: the timer stores its end time, so it stays accurate
- Works offline (PWA)

All data is saved on the device in `localStorage`. No server or login is needed.

## Project structure
```
time_tracker/
├── www/              ← the whole web app (Capacitor will use this folder)
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   ├── manifest.json ← makes it installable (PWA)
│   ├── sw.js         ← offline cache
│   └── icons/
└── README.md
```

## Run it on your PC
Option 1: double-click `www/index.html`. It opens in your browser and works, but without offline mode.

Option 2 (recommended): serve it locally:
```bash
npx serve www
# or
python -m http.server 8080 --directory www
```
Then open the URL it prints. On your phone (same Wi-Fi), open `http://<your-PC-IP>:8080`.

## Next step: Android app (Capacitor)
Requirements: Node.js and Android Studio.
```bash
npm init -y
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap init "Focus Bubbles" com.amandeep.focusbubbles --web-dir www
npx cap add android
npx cap open android      # build and run from Android Studio
```
After changing web files, run `npx cap sync`.

For the Android version, we'll add the `@capacitor/local-notifications` plugin so the "session complete" alert still fires when the app is in the background.

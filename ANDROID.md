# Deepdots Android app: a beginner's guide

The Android app is the **same Deepdots web app** (the `www/` folder) inside an Android "shell" made with **Capacitor**. One code base, two outputs:

```
deepdots_app/
├── www/                   ← the app itself (website AND inside the Android app)
├── android/               ← the Android shell (Android Studio project)
├── capacitor.config.json  ← app id "app.deepdots", name, splash settings
├── package.json           ← Capacitor and its plugins
└── scripts/make_android_assets.py  ← makes the app icons and splash screens
```

What the Android app adds on top of the website:
- **Alarm notification** when time is up, even if the app is closed or the phone is locked
- **Google sign-in** through a secure browser window that returns to the app (`app.deepdots://login-callback`)
- **Back button** (closes a sheet, goes back to Tasks, then minimises)
- **Export** opens Android's share sheet (save to Drive or Files, send on WhatsApp, and so on)
- App **icon**, **splash screen**, and status-bar colours that follow the light/dark theme

---

## A. Install the app on your phone (no tools needed)

GitHub builds a fresh test app (APK) automatically every time the code changes, and publishes it at one fixed link.

1. On your **Android phone**, open this link in Chrome:
   **https://github.com/ArtemisFwl/deepdots_app/releases/latest/download/deepdots.apk**
   (no GitHub sign-in needed). `deepdots.apk` downloads.
2. Tap the download (or open **Files → Downloads → deepdots.apk**).
3. Android says it can't install unknown apps from this source: tap **Settings** → turn on **Allow from this source** → go back → **Install**.
4. If **Play Protect** warns you, tap **More details → Install anyway**. That's normal for test apps that don't come from the Play Store.
5. Open **Deepdots**, then sign in with Google.
6. The first time you start a timer, allow **notifications**. If it asks about **Alarms & reminders**, allow that too, so the alarm rings exactly on time.

All test builds (the newest 5) are listed at https://github.com/ArtemisFwl/deepdots_app/releases. Each build is also attached to its run under **Actions → Android app → Artifacts**.

> This is a *debug* (test) build, which is perfect for trying the app. The Play Store needs a *signed release* build; see section D.

**Updating:** open the same link again and install over the old app; your data stays. If Android says "App not installed" because of a conflicting package, uninstall the old Deepdots first. Your data is safe in the cloud.

---

## B. Open the project in Android Studio (optional)

Use this when you want to run the app straight from your PC, see logs, or try native changes.

**One-time setup**
1. Install **Node.js LTS** (22 or newer) from https://nodejs.org. Capacitor needs it, because the plugins' Android code is downloaded by `npm install`.
2. Clone the repo: Android Studio → **File → New → Project from Version Control** → URL `https://github.com/ArtemisFwl/deepdots_app` → folder e.g. `D:\Android Apps\deepdots_app`.

**Every time you want to run the app** (in a terminal, in the `deepdots_app` folder):
```bash
git pull                 # get the latest code from GitHub
npm install              # install or update Capacitor and plugins
npx cap sync android     # copy www/ into the Android project
```
Then in Android Studio: **File → Open → `deepdots_app/android`**, wait for "Gradle sync" to finish, plug in your phone (with USB debugging on) or start an emulator, and press the green **▶ Run** button.

**Turn on USB debugging on your phone:** Settings → About phone → tap **Build number** 7 times → back to Settings → **Developer options** → turn on **USB debugging**.

**If Gradle complains about Java:** Android Studio → Settings → Build, Execution, Deployment → Build Tools → Gradle → **Gradle JDK** → choose **JetBrains Runtime 21** (bundled).

---

## C. How changes reach the website *and* the Android app

| You change… | Website | Android app |
|---|---|---|
| Anything in `www/` (screens, features, text) | Live about 1 minute after the push (Netlify) | A new APK is built automatically, so install the new APK (or, later, a Play Store update) |
| Native things (`android/`, permissions, plugins) | – | New APK / app version |
| Database (`supabase/`) | Instantly for both | Instantly for both |

So one change, pushed once, updates both. Later we can add **live updates** (for example Capgo), so web-code changes reach installed apps without a new version.

---

## D. Publishing on Google Play (later)

You'll need:
1. A **Google Play Developer account** (one-time fee, about US$25).
2. A **signing key (keystore)**. **Keep a backup of it in two safe places.** If it's lost, you can never update the app on Play again. It must **never** be committed to GitHub (`*.jks` and `*.keystore` are already git-ignored).
3. A **release build (AAB)** signed with that key. We'll add a GitHub workflow that builds it using the key stored as **GitHub Secrets**.
4. Store listing: screenshots, short and full description, privacy policy URL (`https://deepdots.netlify.app/privacy.html`), and the content rating questionnaire.

Claude will guide you through each step when you're ready.

---

## E. Settings that make the Android app work (already done)

- **App id:** `app.deepdots` (permanent once on Play)
- **Supabase → Authentication → URL Configuration → Redirect URLs** includes `app.deepdots://login-callback`
- **AndroidManifest.xml** has the `app.deepdots://login-callback` link, plus notification, exact-alarm and vibrate permissions
- **Versions:** `versionName` is in `android/app/build.gradle`; `versionCode` counts up automatically on GitHub (one per build)

## F. Updating icons or the splash screen
Edit `scripts/make_android_assets.py`, run `python scripts/make_android_assets.py` (needs `pip install pillow`), then commit.

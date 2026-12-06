# Deepdots ⏱️●

A simple study and work timer, built as a SaaS. Set a duration (for example 20 minutes) and press **Start**. When the timer finishes, a **dot** appears in the *Today* section. Sign in with Google and your dots sync across all your devices, with stats on where your time goes.

## Features
- **Landing page** at `/`. The app itself lives at `/app.html`. Both have a **light / dark theme** toggle (☀️/🌙), saved per device and following the system setting by default.
- **Google sign-in** (Supabase Auth). There is also a guest mode; guest data moves into the account on sign-in.
- **Tasks first:** the app opens on **Tasks**, with today's dots and your task cards. Tap a task to open **its timer page**, showing only that task's progress, stats, today's dots and recent days.
- **Targets** are a number of hours (for example 50 hours of Python), with a **progress bar** and "time to go".
- **Timer:** presets or custom length; **Pause/Resume**; **■ Stop & save** keeps the minutes done when you need to leave early; **Discard** (tap twice) throws a session away.
- **Partial dots:** a session stopped early is filled in proportion (10 of 20 min = half-filled dot).
- **Alarm** rings for up to 60 s when time is up. It's pre-scheduled, so it's on time in a background tab. A **Time's up** sheet shows a **motivational message** (150 messages in `messages.js`, with no repeats among the last 50) and offers **one-click Restart**.
- **Edit / archive / delete tasks.** Delete removes the task and its dots, after tapping twice to confirm.
- **Stats tab:** totals, daily average, streak, best day, a daily chart, a by-task breakdown, and all earlier dots.
- **Cloud sync** with an offline queue; **Row Level Security** keeps each user's data private.
- **Running timer syncs across devices:** start on the laptop, then pause or stop it on the phone. A session finished on two devices is saved once.
- **Notes:** write a note while the timer runs (time-stamped, tagged with the task), or add one later by tapping any dot. The Notes tab lists every note with search and task filters. Notes are private by default; a switch in Friends shares today's notes with friends, and any single note can be marked Private (`migration_006_notes.sql`).
- **Friends:** share your progress with a friend by Gmail, or ask to see theirs. The person whose progress is shared always has to say yes. Friends see today's time and dots, time per task, a live "focusing now" status, the last 7 days and the streak. Sharing back takes one tap, and either side can stop at any time. All of it goes through database functions (`migration_005_friends.sql`), so friends never read raw data.
- **Account menu:** export everything as JSON or CSV, send feedback, delete your account (or erase guest data), and see the app version.
- **Error reports:** JavaScript and sync errors go to the `client_errors` table, which only you can read in the dashboard.
- **Installable PWA**, ready for Android with Capacitor.

## Android app
The same app runs on Android through **Capacitor** (`android/`, app id `app.deepdots`). GitHub builds a test APK on every change (**Actions → Android app → Artifacts**). See **[ANDROID.md](ANDROID.md)** for installing it, using Android Studio, and publishing on Google Play.

## Operations
- **Tests:** browser tests with `pip install playwright && python -m playwright install --with-deps chromium && python tests/e2e.py`; database tests with `cd tests && npm install && node db_test.mjs` (in-memory Postgres). GitHub Actions runs them on every push (`.github/workflows/test.yml`).
- **Keep-alive:** `.github/workflows/keep-alive.yml` calls the `keep_alive()` function every 2 days, so the free Supabase project isn't paused. You can run it by hand from the GitHub **Actions** tab.
- **Fewer Netlify deploys:** `netlify.toml` skips deploys when nothing in `www/` changed, which saves credits.
- **See errors:** Supabase → Table Editor → `client_errors`.

## Project structure
```
time_tracker/
├── www/                  ← the whole app (static files: host anywhere; Capacitor uses this folder)
│   ├── index.html        ← landing page
│   ├── app.html          ← the app
│   ├── style.css
│   ├── app.js            ← timer, sync, stats
│   ├── config.js         ← your Supabase URL + anon key go here
│   ├── vendor/supabase.js ← Supabase library (bundled, so the app works offline)
│   ├── manifest.json, sw.js, icons/
├── android/              ← Android app (Capacitor); see ANDROID.md
├── supabase/schema.sql   ← tables + security rules (run once in Supabase)
├── netlify.toml / vercel.json  ← hosting config (publish the www folder)
└── README.md
```

## Setup (one time, about 20 minutes)

### 1. Create the Supabase project
1. Sign up at https://supabase.com and click **New project**. Pick the region closest to your users (Mumbai for India).
2. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql`, and click **Run**. (Upgrading an existing database? Run the `supabase/migration_00*.sql` files you haven't run yet, in order; this project has had 002 to 005 applied.)
3. Go to **Project Settings → API** and copy the **Project URL** and the **anon public** key into `www/config.js`.
   (The anon key is meant to be public; the security rules protect the data. Never put the `service_role` key in the app.)

### 2. Turn on Google login
1. Go to https://console.cloud.google.com, create a project, then open **APIs & Services → OAuth consent screen**. Choose External and fill in the app name and your email.
2. Open **Credentials → Create credentials → OAuth client ID** and choose **Web application**.
   - Authorized redirect URI: `https://<your-project-ref>.supabase.co/auth/v1/callback` (Supabase shows this exact URL on the Google provider page).
3. Copy the Client ID and Client Secret into Supabase **Authentication → Sign In / Providers → Google**, then enable it.
4. In Supabase **Authentication → URL Configuration**:
   - **Site URL:** your live URL, for example `https://deepdots.netlify.app`
   - **Redirect URLs:** add the live URL and `http://localhost:8080` for local testing.

### 3. Run locally
```bash
python -m http.server 8080 --directory www
```
Open http://localhost:8080 and sign in with Google.

### 4. Put it on the internet (free)
Push this repo to GitHub, then do one of the following:
- **Netlify:** Add new site → Import from GitHub → pick the repo. `netlify.toml` already says to publish `www`.
- **Vercel:** New Project → import the repo. `vercel.json` already sets the output to `www`.

Every push to GitHub redeploys the site automatically. Add your live URL to Supabase's Redirect URLs (step 2.4). Later you can buy a domain and connect it in Netlify or Vercel.

## Looking at the data
In Supabase **Table Editor**, `profiles` lists every user who signed up and `sessions` holds every dot. The SQL Editor is handy for quick numbers, for example:
```sql
select count(*) as users from profiles;
select date(completed_at) as day, count(*) as dots, sum(minutes) as minutes
from sessions group by 1 order by 1 desc limit 30;
```

## Roadmap
- [ ] Payments: a Pro plan through Razorpay or Stripe (a webhook sets `profiles.plan = 'pro'`)
- [ ] Landing page with pricing
- [ ] Android app with Capacitor, plus local notifications and Google login through a deep link
- [ ] Daily goals and reminders

# Deepdots ⏱️●

A simple study and work timer, built as a SaaS. Set a duration (for example 20 minutes) and press **Start**. When the timer finishes, a **dot** appears in the *Today* section. Sign in with Google and your dots sync across all your devices, with stats on where your time goes.

## Features
- **Landing page** at `/`. The app itself lives at `/app.html`.
- **Google sign-in** (Supabase Auth). There is also a guest mode for trying the app without an account; guest data moves into the account on sign-in.
- **Tasks** such as "Python" or "Deep Learning", each with an optional **target**: hours per day, per week, or in total, with a **progress bar**.
- **Per-task summary:** time today, this week and all time, plus the number of dots.
- **Timer** with presets or a custom length, pause/resume, and it survives a refresh.
- **Alarm:** rings for up to 60 s when time is up. It's scheduled in advance, so it's on time even in a background tab. A **"Time's up" sheet** offers **one-click Restart** or Done.
- **Dots:** one per finished session. Size depends on minutes, color depends on the task.
- **Stats tab:** totals, daily average, streak, best day, a daily chart, and a by-task breakdown.
- **Cloud sync** with an offline queue; **Row Level Security**, so each user sees only their own data.
- **Installable PWA**, ready for Android with Capacitor.

## Project structure
```
time_tracker/
├── www/                  ← the whole app (static files: host anywhere; Capacitor uses this folder)
│   ├── index.html        ← landing page
│   ├── app.html          ← the app
│   ├── style.css
│   ├── app.js            ← timer, sync, stats
│   ├── config.js         ← your Supabase URL + anon key go here
│   ├── manifest.json, sw.js, icons/
├── supabase/schema.sql   ← tables + security rules (run once in Supabase)
├── netlify.toml / vercel.json  ← hosting config (publish the www folder)
└── README.md
```

## Setup (one time, about 20 minutes)

### 1. Create the Supabase project
1. Sign up at https://supabase.com and click **New project**. Pick the region closest to your users (Mumbai for India).
2. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql`, and click **Run**. (On an existing database from before tasks were added, run `supabase/migration_002_tasks.sql` instead.)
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

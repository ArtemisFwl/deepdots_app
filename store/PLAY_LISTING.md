# Deepdots: Google Play listing and form answers

Everything Play Console asks for, ready to copy. Graphics are in this folder:
`icon-512.png`, `feature-graphic.png`, `screenshots/*.png` (remake them with `python3 scripts/make_store_assets.py`).

## Main store listing

**App name** (max 30): `Deepdots: Focus Timer`

**Short description** (max 80):
`Focus timer for study & work. Every session becomes a dot. Track hours & notes.`

**Full description** (max 4000):

```
Deepdots is a calm focus timer for studying, coding, practising music or any work that needs deep attention. Every focus session you finish becomes a coloured dot, so you can see your effort pile up day after day.

TRACK EVERY GOAL
• Create a task for each thing you work on: an exam, a course, an instrument, a side project
• Give it an hours target (for example 50 hours for exam prep) and watch the progress bar fill
• Every task gets its own colour, so your day is easy to read at a glance

FOCUS, THEN COLLECT A DOT
• Pick 10, 15, 20, 25, 45 or 60 minutes, or any custom length
• An alarm rings when time is up, even when your phone is locked
• Start the next session again with one tap
• Had to stop early? Stop & save keeps the minutes you did as a partly filled dot
• Short motivational messages keep you going

NOTES FOR EVERY SESSION
• Write a note while the timer runs: what you studied, what to do next
• Tap any dot later to read its notes or add another one
• Every note has a date, a time and a task tag
• The Notes tab keeps all notes in one place, with search and task filters

SEE YOUR PROGRESS
• Daily totals, streaks, your best day and time per task
• 7, 30 and 90 day charts

STUDY WITH FRIENDS
• Share your progress with friends you choose, by email
• See their focus time, dots, streak and whether they are focusing right now
• Nothing is shared until both of you agree, and either of you can stop any time
• Your notes stay private unless you turn on sharing, and any note can be marked private

YOUR DATA, YOUR CHOICE
• Sign in with Google to sync between your phone and the website (deepdots.netlify.app)
• Or use guest mode: no account, data stays on your device
• Works offline and syncs when you are back online
• Light and dark theme
• Export your data as JSON or CSV, or delete your account from the app at any time
• No ads

Small steps, every day. One dot at a time.
```

**App icon:** `icon-512.png` · **Feature graphic:** `feature-graphic.png` · **Phone screenshots:** all 5 in `screenshots/`

## Store settings
- **App or game:** App · **Free or paid:** Free
- **Category:** Productivity
- **Tags:** Productivity, Education (pick the closest offered)
- **Email:** artemisfowl795@gmail.com
- **Website:** https://deepdots.netlify.app
- **Privacy policy:** https://deepdots.netlify.app/privacy.html

## App content (policy forms)
- **Ads:** No, the app does not contain ads.
- **App access:** All functionality is available without special access. (Note for reviewers: "Tap 'Try without an account' to try everything without an account, or sign in with any Google account. Friends features need a signed-in account; any Google account works.")
- **Target audience:** 13–15, 16–17, 18 and over. Not designed for children. App does not appeal to children.
- **Content rating (IARC):** Category "All other app types" (utility/productivity). Violence, sexuality, language, drugs, gambling: No. Users can interact or exchange content: **Yes** (progress and notes shared only with friends the user approves). Shares user's location: No. Digital purchases: No.
- **News app:** No · **Government app:** No · **Financial features:** None · **Health:** None
- **Account deletion URL:** https://deepdots.netlify.app/delete-account.html

## Data safety
- **Does the app collect or share user data?** Yes (collects; nothing is shared with third parties).
- **Encrypted in transit?** Yes (HTTPS).
- **Can users request deletion?** Yes (in app, and via the deletion URL above).
- **Is collection required?** Optional for all types below (guest mode works without an account).

| Data type | Collected | Shared | Purpose |
|---|---|---|---|
| Personal info → Name | Yes | No | Account management, App functionality |
| Personal info → Email address | Yes | No | Account management, App functionality |
| Personal info → User IDs | Yes | No | Account management, App functionality |
| App activity → Other user-generated content (task names, notes) | Yes | No | App functionality |
| App activity → Other actions (focus sessions: length and time) | Yes | No | App functionality |
| App info and performance → Crash logs | Yes | No | App functionality (fixing bugs) |
| App info and performance → Diagnostics | Yes | No | App functionality (fixing bugs) |

Not collected: location, contacts, photos/videos, audio, files, calendar, financial info, health, messages, web history, device IDs.
Sharing with friends happens only when the user asks for it, so it does not count as "sharing" in this form.

## Permissions to expect questions about
- **Alarms & reminders (SCHEDULE_EXACT_ALARM):** used so the end-of-session alarm rings exactly when the focus timer finishes. Core feature: timer.
- **Notifications (POST_NOTIFICATIONS):** the time's-up alarm notification.

## Release notes for the first closed test
```
First test version of Deepdots on Google Play. Please use it for your study or work sessions and tell us what breaks or feels confusing. Thank you for testing!
```

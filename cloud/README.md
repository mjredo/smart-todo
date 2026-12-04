# Smart To Do Cloud

Smart To Do running on its own backend, with no Microsoft dependency. It's one
Cloudflare Worker (`smart-todo`) that does four jobs:

- serves the app itself, from `public/`
- stores lists, tasks, steps, notes, attachments and the synced settings (focus
  lists, smart lists, time log, order, sidebar) in **D1** (`smart_todo`)
- signs you in with a **passkey**: fingerprint, face, Windows Hello or the phone's screen lock
- sends **reminder notifications** from a once-a-minute cron

**Live URL:** https://smart-todo.mrnarang.workers.dev

The API answers the same paths and JSON that the app used with Microsoft Graph
(`/api/me/todo/lists/...`, `checklistItems`, `/api/me/drive/special/approot:/focus.json:/content`).
That's why the app's data code barely changed. Task ids carry over from To Do, so focus
lists, the time log and manual order still point at the right tasks.

## What's new compared with the To Do version

- **Files & links on every task.** Paste a OneDrive, Google Drive or SharePoint share link,
  or upload a photo or PDF (up to 25 MB). A paperclip count shows on the task row.
- **History** for each task: created, completed, reopened, due-date changes, moves and
  attachments. If a task has been pushed back 3 or more times, it says so.
- **Real move between lists.** The task keeps its id, notes, steps, attachments and focus-list spot.
- **Repeating tasks** create their next copy on the server, as To Do did.
- **Passkeys & backup** (sidebar → Maintenance) lets you add or remove passkeys,
  download a full backup, import, sign out everywhere, and create **automation tokens**.
- **Notes timeline.** Each note entry is its own card, newest first, with older ones loaded
  10 at a time. You can edit or delete a single entry, and the server keeps one row per
  entry (`notes` table). The note text format hasn't changed.
- **Daily log** (Views → Daily log): one day's note entries grouped by project and task,
  plus what was completed, created and still due. **Copy as text** replaces the OneNote
  daily page.
- **Task numbers** (№312). Search finds a task by its number, and `GET /api/tasks/by-num/312`
  looks one up.
- **Waiting on + follow-up date** on each task, with a **Waiting on** view. The pill turns red
  on the follow-up day.
- **Project pages** (⋯ next to a list → Project page): counts, waiting items, next due, the
  whole project's note timeline, files and links, and recently done.
- **Inbox** of suggested changes: add a note, new task, change due date or mark done.
  The briefing or Claude posts them with a token (`POST /api/suggestions`), and you accept or
  dismiss each one.
- **Share to Smart To Do** from the Android share sheet, after installing the app. Links,
  photos and files go onto a new or an existing task.

- **SharePoint sync** (Maintenance → SharePoint sync): each linked project list writes its
  tasks to the site's task list and every note entry to its Contact Log, replacing the
  To Do flows. Setup and details are in [SHAREPOINT-SYNC.md](SHAREPOINT-SYNC.md).

## Secrets

`.secrets.txt` (git-ignored, in this folder) holds the values that were uploaded with
`wrangler secret bulk`:

| Name | What it's for |
|---|---|
| `SETUP_CODE` | Creates a passkey on a new device. Keep it somewhere safe, such as your password manager. |
| `VAPID_PRIVATE_KEY` | Signs web push. Its public half is `VAPID_PUBLIC_KEY` in `wrangler.jsonc`. |
| `ACTION_SECRET` | Signs the Done / Snooze buttons on notifications. |
| `CLIENT_SECRET` | The Smart To Do Entra app's secret, used for SharePoint sync. Not set until you do setup. |

To change the setup code, run `npx wrangler secret put SETUP_CODE`.

## Moving over from Microsoft To Do

1. **Create your passkey.** Open the live URL on the PC, choose **New device? Use setup
   code**, enter the code and approve with Windows Hello. Do the same on the phone in Chrome.
   (If Chrome syncs passkeys through Google Password Manager, the phone may just offer
   **Sign in with passkey** instead.)
2. **Export from the current app.** In the To Do version, open the sidebar and choose
   **Maintenance → Export everything**. It only reads To Do and downloads
   `smart-todo-export-YYYY-MM-DD.json`.
3. **Import.** In the cloud app, choose **Maintenance → Passkeys & backup → Import…** and
   pick that file.
4. **Reminders.** In the cloud app, turn on **Reminder notifications** on each device. Then
   turn them **off** in the old app on that device, or you'll get every reminder twice.
5. **Install** the cloud app (Chrome → Install app) on the PC and phone, and switch over.
   From here on, make changes only in the cloud app. Running the import again **replaces**
   everything, so only do that if you want to start over from To Do.
6. **Retire the old pieces** once you're happy (about a week in):
   - the `smart-todo-push` worker: `npx wrangler delete` in `push-worker/`
   - its Entra client secret and app permissions
   - the GitHub Pages site

## Commands

Run these from this folder:

```
npm run dev              # local server on :8787 (DEV_NO_AUTH=1 from .dev.vars, localhost only)
npm test                 # end-to-end tests; needs the cloud-dev and cloud-auth servers from .claude/launch.json
npm run migrate:remote   # apply new migrations/ to the live database
npx wrangler deploy      # ship
npx wrangler tail        # live logs
```

## Limits and costs

All of this fits the free Workers plan.

- **D1:** 5 GB, and 100k writes a day.
- **KV** holds uploaded files: 1 GB, and 1,000 writes a day.
- **Cron:** reminders read D1 once a minute.

For bigger files, enable R2 in the dashboard and add the `FILES` bucket binding noted in
`wrangler.jsonc`. The code uses R2 automatically when it's there.

Backups: **Download backup** gives you a full JSON copy whenever you want one. D1 also keeps
point-in-time recovery for 7 days on the free plan (`wrangler d1 time-travel`).

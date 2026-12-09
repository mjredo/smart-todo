# Keeping SharePoint in sync after Microsoft To Do goes away

## What runs today

The "today" picture comes from the Power Automate flow notes saved on 2026-08-01, your
OneNote pages, and the Brain vault.

**Flows.** Each property has three flows, all triggered by **Microsoft To Do**:

| Flow | Trigger | What it does |
|---|---|---|
| `{prop}new` | A to-do is created in that property's list | Creates an item in the project site's task list (for example `/sites/627` → "Task List", about 580 items) |
| `{prop}update` | A to-do is updated | Updates that item, or creates it if it's missing |
| `{prop}_DeleteTask` | Run by the scheduled `DailyRun` flow | Lists the to-dos; for each completed one, closes or deletes its SharePoint item |

**`DailyRun` also does two other jobs:**
- **CreateDailyNotes** writes a page per day to the OneNote notebook
  *Manoj @ Work → Daily Activity Reports → 2026*. Each line looks like
  `312-627 Broadway Ave-<task title>- 01/11/2026, 11:41 <latest note>`.
  **312 is the SharePoint item ID.** That's the "task 392 / 684" your daily briefing refers to.
- **OneDrive cleanup.**

**Contact Log.** Separately from the flows, every project site has a **Contact Log** list for
daily activity: 13,990 entries across 20 projects. `ContactLogHub.accdb` reads all of them.
627 S Broadway has no Contact Log list yet.

**What breaks.** Every trigger above is a To Do trigger. When To Do and its sync backend are
retired, nothing fires: SharePoint task lists stop updating and the OneNote daily page stops
being written. The Contact Log lists themselves keep working, since they're SharePoint.

## Recommendation: Smart To Do Cloud writes to SharePoint itself

The Cloudflare worker already knows the moment a task is created, changed, completed or
gets a note. It would call SharePoint directly through Microsoft Graph and replace the three
flows per property with one piece of code:

| Event in Smart To Do | SharePoint result |
|---|---|
| Task created in a property list | New item in that site's task list. **The SharePoint item ID becomes the task number**, so №392 in the app is task 392 in SharePoint and in the briefing. |
| Title, due date, waiting-on or follow-up changed | That item is updated |
| Completed | Item marked **Completed** (with the date) instead of deleted, so the project keeps its history |
| Deleted | Item deleted (or marked Cancelled, your choice) |
| **Each note entry** | **One row in the project's Contact Log**: date and time, task number and title, person, entry type (note / call / site visit / time), text |

That last row is what makes notes "separate line items in a timeline" on the SharePoint side
too. The project's history stays with the project, in one list, one row per entry, and
SharePoint Online maintains it. ContactLogHub, Access and the Brain analysis keep working
unchanged, because they already read Contact Log.

**How it stays reliable:**
- Every SharePoint write goes into a queue table in D1.
- The once-a-minute cron sends it, retries if SharePoint is slow or down, and never sends the
  same thing twice.
- Each row carries the Smart To Do id, so a retry updates the row instead of duplicating it.
  (That's the duplication trap the old flows hit in August.)
- Existing SharePoint items are matched to imported tasks by their To Do id, so nothing gets
  re-created at switch-over.

**What it needs from you (one time, in Entra):**
1. On the existing **Smart To Do** app registration, add the Graph application permission
   **`Sites.Selected`** and grant admin consent. This permission sees *no* sites until you grant them.
2. Grant it **write** on each project site (`/sites/627`, `/sites/1811`, `/sites/2406` …). I'll
   give you the one PowerShell line per site.
3. Create a Contact Log list on `/sites/627`, from the same template as the other projects.

The worker already has the app's client secret from the reminder setup, so no new secret is needed.

### Suggested Contact Log columns

Add these to the template; existing rows are untouched:
- `TaskNo` (number)
- `TaskTitle` (text)
- `EntryType` (choice: Note, Call, Site visit, Decision, Time, Email)
- `Person` (text)
- `Source` (choice: Smart To Do, Manual, Flow)
- `SmartTodoId` (text, indexed, for safe retries)

The task list gains:
- `WaitingOn` (text)
- `FollowUp` (date)
- `LastNote` (multiple lines)
- `SmartTodoId` (text, indexed)

## Rebuilding the daily notes

Today one flow writes one long OneNote page per day. Instead:

1. **Daily log in the app (built).** Pick any day and see every note entry, grouped by
   project, then task, plus what was completed, created and still due. It has a
   **Copy as text** button.
2. **Contact Log rows (with the sync above).** The daily view in SharePoint becomes a saved
   *view* of Contact Log filtered to today and grouped by project. There's no page to
   generate, and every entry stays searchable and filterable forever.
3. **The morning briefing reads `/api/daily`** with an automation token instead of OneNote.
   It sends its "📌 update task 684" items to the **Inbox**, where you accept each one with a tap.
4. **Optional:** a nightly worker job writes `MMDDYYYY-tasks.md` into TodayReview, so the
   briefing picks up yesterday's activity like the phone, SMS and WhatsApp files. This needs
   one more Graph grant on your OneDrive.

Once 1–3 are in place, retire the OneNote daily pages and `CreateDailyNotes`.

## Alternatives considered

- **Keep the flows, change their trigger.** The worker drops a row into a SharePoint "sync
  inbox" list, and each flow triggers on *When an item is created* in that list. It works,
  but you'd maintain about 20 flows plus an extra hop. An HTTP trigger would be simpler but
  needs a Power Automate Premium licence.
- **Make SharePoint the app's database.** This brings Microsoft sign-in back into the app,
  loses offline use, and is slower. Not recommended.

## Status: built (2026-11-19), off until you finish setup

The sync is in `src/sharepoint.js` and has been tested end to end against a stand-in for
SharePoint (`test/mock-graph.mjs`). It does nothing until a list is linked and turned on.

**How it works**
- Every task change (create, edit, note, complete, move, delete) queues the task in D1.
- A cron runs every 2 minutes. It works out what SharePoint should hold, compares that with
  a hash of the last write, and sends only the difference in one Graph `$batch` request.
- If SharePoint fails, the task stays queued and is retried after 2, 4, 8 … 60 minutes.
  Errors show under **Maintenance → SharePoint sync**, with a **Sync now** button.
- When you turn a list on, it first **links** the items already in the task list to the
  imported tasks, using the To Do id column (or exact title). Only then does it create the
  missing open tasks. Tasks completed before sync started are never re-created.
- Note entries written **after** sync is turned on go to the Contact Log, one row each. The
  13,990 rows already there are not touched.
- If someone deletes an item in SharePoint, it's created again on the next change.
- Pausing a list leaves SharePoint alone. When you resume, it catches up on what happened
  while it was paused, including deletes.
- Tasks show their SharePoint number as a pill, for example **627-312**. Search finds
  "627-312", and Inbox suggestions can say `"spRef": "627-312"`.

**Column mapping.** **Check site** reads the real columns and maps them automatically:
- Task list: Title, due date, status (with its choice values), completed date, waiting on,
  follow up, last note, SmartTodoId, and the To Do id.
- Contact Log: Title, Date of Entry, Details, Category, person, task number, and so on.

Anything it can't match is left out, so a missing column never breaks a write. You can
edit the mapping as JSON on the same screen.

## Setup, in order

1. **Entra grants.** Run `cloud/sharepoint-grant.ps1` in PowerShell as an admin. It adds
   `Sites.Selected` to the Smart To Do app and grants write on each project site listed at
   its top (edit the list first).
2. **Client secret.** Give the worker the app's client secret (the same one the reminder
   worker uses, or a new one from Entra → Smart To Do → Certificates & secrets):
   `npx wrangler secret put CLIENT_SECRET` in `cloud/`.
3. **627's Contact Log.** Create a Contact Log list on `/sites/627` from the project
   template. Until then, leave its "Contact Log list" box empty and only tasks sync.
4. **Per property, at cutover:**
   - Turn **off** that property's three Power Automate flows (`{prop}new`, `{prop}update`,
     `{prop}_DeleteTask`).
   - In the cloud app, open **Maintenance → SharePoint sync → Link to site**.
   - Enter the site URL and the list names, choose **Check site**, look over the mapping,
     then choose **Turn on**.
5. Once every property is on, turn off `DailyRun` / `CreateDailyNotes`. The daily view is
   the in-app **Daily log** plus a Contact Log view filtered to today.

Not yet tested against the real tenant: the column names and choice values (Check site will
show them), and throttling under a full first link of ~580 items. Linking runs 200 items per
pass and 10 tasks per pass, so a big list takes a few minutes.

## SharePoint as the fallback (added 2026-12-04)

Sync also runs back from SharePoint, so you can keep working on the project sites if the
app or Cloudflare is down. Every 2-minute pass first reads what changed on each linked site
(one `$batch` call for all sites, `fields/Modified ge <cursor>`), then pushes as before.

| Done in SharePoint | Result in Smart To Do |
|---|---|
| Task item: title, due date, waiting on, follow up edited | Copied to the task (history shows "sharepoint-edit") |
| Task item: status set to Completed / Cancelled, or back to open | Task completed, or reopened |
| Text typed at the top of the task's Description | A new note entry (then its own Contact Log row); any other Description edit replaces the log |
| New task item (created after sync was turned on) | New task in that list, linked to the item |
| New Contact Log row with a Task No | A note entry on that task (person from the Person column). It is recorded as already in Contact Log, so it isn't posted again |

- **Description holds the whole note log**, newest first with dividers, exactly as the old
  flows wrote it, so a task item (open or completed) keeps its history. Each entry is also
  its own Contact Log row, with **TaskNo** = the task's SharePoint item ID.
- Only people's changes are read. The app's own writes are recognised by `lastModifiedBy`
  (the Smart To Do app id) and skipped, so nothing echoes.
- Each site has a cursor in `sp_state` (`pull:<listId>`), starting when sync was turned on.
  Older items are never turned into tasks, even if edited later.
- If the same task is changed in both places between two passes, the SharePoint change wins
  for the fields above. That's the fallback case, so it's the right default.
- Deleting an item in SharePoint still doesn't delete the task; the item is created again on
  the next change.
- If reading changes fails, the push still runs; the error shows in `wrangler tail`.

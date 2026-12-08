# Daily briefing: use Smart To Do `daily_log` instead of the DailyOneNote file

Edit for the live `daily-briefing-manoj` SKILL.md on MJ-Yoga. Three spots change; nothing else in the process changes.

---

## 1. STEP 1 — PRE-FLIGHT FILE CHECK

Replace the "You need all 4 of these" list with:

```
List the files in TodayReview. You need these 3 files:
1. MMDDYYYY-phone.txt — voice/call notes
2. MMDDYYYY-SMS.txt — SMS summary
3. MMDDYYYY-WhatsApp.txt — WhatsApp summary

There is NO DailyOneNote file any more (retired 12/2026). Task activity comes
live from Smart To Do Cloud in Step 2. Do NOT flag "DailyOneNote missing" and do
NOT tell Manoj to check the OneNote export task on MJ-Yoga.
```

In the "Inputs:" status line, replace `OneNote OK/MISSING` with
`Smart To Do OK (N note entries)`, or `Smart To Do FAILED` if the connector call errors.

---

## 2. STEP 2 — replace the whole "CONTEXT + HISTORY … DailyOneNote HTML file" block with:

```
**CONTEXT + HISTORY — Smart To Do Cloud (live, via the Smart To Do connector).**
This replaces the DailyOneNote HTML file. Nothing is saved to TodayReview; pull it fresh every run.

1. Call `daily_log` with `date` = TODAY (YYYY-MM-DD, Los Angeles time).
   ⚠️ Pass the date explicitly — with no date the tool returns YESTERDAY.
2. Also call `daily_log` with `date` = YESTERDAY and use only the entries timed AFTER
   yesterday's briefing ran (~4:30 PM). Manoj and Claude often log notes in the evening,
   and those would otherwise never reach a briefing.
3. Read the output in full: every note entry by project and task, plus tasks completed,
   created, reopened, moved, and still open and due. Do not summarize it away.
   Use `max_note_chars: 3000` so long entries aren't cut off.
4. To check whether an item already exists as a task (instead of the old To-Do history
   cross-check), call `find_tasks` with a few key words, and `get_day` for what's open
   and overdue. Use `get_task` when you need a task's full note history.

Use this to (a) avoid duplicating tasks that already exist in Smart To Do, (b) ground every
"📌 Update to existing task: [#num title] — [new info]" in what the task notes actually say,
and (c) fill ✅ Completed Today from the tasks completed in the log.
Only surface genuinely NEW tasks/issues, or updates that should be added to existing tasks.
```

---

## 3. Wording elsewhere

Wherever the skill says "Microsoft To-Do" when talking about existing tasks
(Step 2 rules, Step 4 "Genuinely NEW tasks not already in Microsoft To-Do"),
change it to "Smart To Do".

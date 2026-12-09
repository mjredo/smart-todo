/* Repeating tasks. Microsoft To Do creates the next copy of a repeating task when one
   is completed; this does the same thing. Patterns are To Do's own shape:
   {pattern:{type,interval,daysOfWeek,dayOfMonth,month}, range:{type,startDate,endDate,numberOfOccurrences}} */

const WD = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function parseYmd(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
const ymd = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 864e5);
function addMonths(d, n, dom) {
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(dom || d.getUTCDate(), last)));
}

/* Next due date (YYYY-MM-DD) after `fromYmd`, or null if the series has ended. */
export function nextDue(rec, fromYmd) {
  const p = rec && rec.pattern;
  const from = parseYmd(fromYmd);
  if (!p || !from) return null;
  const iv = Math.max(1, +p.interval || 1);
  let next;
  switch (p.type) {
    case "daily":
      next = addDays(from, iv);
      break;
    case "weekly": {
      const days = (p.daysOfWeek || []).map((d) => WD.indexOf(String(d).toLowerCase())).filter((i) => i >= 0).sort();
      if (!days.length) { next = addDays(from, 7 * iv); break; }
      const dow = from.getUTCDay();
      const later = days.find((d) => d > dow);
      next = later != null ? addDays(from, later - dow) : addDays(from, 7 * iv - dow + days[0]);
      break;
    }
    case "absoluteMonthly":
    case "relativeMonthly":
      next = addMonths(from, iv, p.type === "absoluteMonthly" ? p.dayOfMonth : null);
      break;
    case "absoluteYearly":
    case "relativeYearly":
      next = addMonths(from, 12 * iv, p.type === "absoluteYearly" ? p.dayOfMonth : null);
      break;
    default:
      return null;
  }
  const r = rec.range || {};
  if (r.type === "endDate" && r.endDate && ymd(next) > String(r.endDate).slice(0, 10)) return null;
  return ymd(next);
}

/* Build the next occurrence's data from a just-completed task, or null. */
export function nextOccurrence(data, newId, nowIso, graphUtc) {
  const rec = data.recurrence;
  if (!rec || !rec.pattern || !data.dueDateTime || !data.dueDateTime.dateTime) return null;
  const fromYmd = String(data.dueDateTime.dateTime).slice(0, 10);
  const due = nextDue(rec, fromYmd);
  if (!due) return null;
  const r = rec.range || {};
  let range = r;
  if (r.type === "numbered") {
    const left = (+r.numberOfOccurrences || 1) - 1;
    if (left < 1) return null;
    range = { ...r, numberOfOccurrences: left };
  }
  const shift = parseYmd(due) - parseYmd(fromYmd);
  const copy = JSON.parse(JSON.stringify(data));
  delete copy.completedDateTime;
  copy.status = "notStarted";
  copy.recurrence = { ...rec, range };
  copy.dueDateTime = { dateTime: due + String(data.dueDateTime.dateTime).slice(10), timeZone: data.dueDateTime.timeZone || "UTC" };
  if (copy.isReminderOn && copy.reminderDateTime && copy.reminderDateTime.dateTime) {
    const m = String(copy.reminderDateTime.dateTime).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (m) copy.reminderDateTime = { dateTime: graphUtc(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) + shift), timeZone: "UTC" };
  }
  copy.checklistItems = (data.checklistItems || []).map((s) => ({ id: newId(), displayName: s.displayName, isChecked: false, createdDateTime: nowIso }));
  copy.createdDateTime = nowIso;
  copy.lastModifiedDateTime = nowIso;
  return copy;
}

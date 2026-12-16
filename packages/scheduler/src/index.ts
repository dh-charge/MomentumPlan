export type BusyBlock = {
  start: Date;
  end: Date;
};

export type SchedulableTask = {
  id: string;
  priority: number;
  estimateMinutes: number;
  dueAt: Date | null;
  locked: boolean;
  lockedStart?: Date | null;
  lockedEnd?: Date | null;
  allowSplit?: boolean;
  /** Manual agenda order from drag-reorder (lower = earlier). */
  position?: number;
  createdAt: Date;
  /** Optional per-bucket work hours; when set, packing uses these instead of global prefs. */
  workHours?: WorkHours | null;
};

/** Hours for a single weekday; used as a per-day override. */
export type DayHours = {
  startMinutes: number;
  endMinutes: number;
  breakStartMinutes?: number | null;
  breakEndMinutes?: number | null;
};

export type WorkHours = {
  /** 0 = Sunday … 6 = Saturday */
  days: number[];
  startMinutes: number;
  endMinutes: number;
  /** Optional lunch break within work day */
  breakStartMinutes?: number | null;
  breakEndMinutes?: number | null;
  /**
   * Optional per-day overrides (keys 0–6). Days without an entry use the
   * default start/end/break on this WorkHours object.
   */
  dayHours?: Partial<Record<number, DayHours>> | null;
  timezone?: string;
};

/** Resolve start/end/break for a given day of week. */
export function hoursForDay(workHours: WorkHours, dow: number): DayHours {
  const override = workHours.dayHours?.[dow];
  if (!override) {
    return {
      startMinutes: workHours.startMinutes,
      endMinutes: workHours.endMinutes,
      breakStartMinutes: workHours.breakStartMinutes,
      breakEndMinutes: workHours.breakEndMinutes,
    };
  }
  return {
    startMinutes: override.startMinutes,
    endMinutes: override.endMinutes,
    breakStartMinutes:
      override.breakStartMinutes !== undefined
        ? override.breakStartMinutes
        : workHours.breakStartMinutes,
    breakEndMinutes:
      override.breakEndMinutes !== undefined
        ? override.breakEndMinutes
        : workHours.breakEndMinutes,
  };
}

export type SchedulerPrefs = {
  workHours: WorkHours;
  planningDays: number;
  minChunkMinutes: number;
  bufferMinutes: number;
};

export type Placement = {
  taskId: string;
  start: Date;
  end: Date;
  atRisk: boolean;
};

export type ScheduleResult = {
  placements: Placement[];
  unplaced: Array<{ taskId: string; reason: string; atRisk: boolean }>;
};

const MS_PER_MIN = 60_000;
/** All task placements snap to 5-minute marks. */
export const SCHEDULE_GRID_MINUTES = 5;

function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

/* ------------------------------------------------------------------------ */
/* Time zones                                                                */
/*                                                                           */
/* Work hours are wall-clock times ("9:00–17:00"), so they must be resolved  */
/* in the user's zone. Without an explicit zone we fall back to the runtime's */
/* local zone — correct on a phone or in a browser, but UTC on a server.      */
/* ------------------------------------------------------------------------ */

type CalendarDate = { y: number; m: number; d: number };

const formatterCache = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormatter(timeZone: string | null | undefined): Intl.DateTimeFormat | null {
  if (!timeZone) return null;
  if (formatterCache.has(timeZone)) return formatterCache.get(timeZone)!;
  let fmt: Intl.DateTimeFormat | null = null;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    fmt = null; // Unknown zone name → runtime-local behaviour.
  }
  formatterCache.set(timeZone, fmt);
  return fmt;
}

/** True when `timeZone` is a zone name this runtime understands. */
export function isValidTimeZone(timeZone: string | null | undefined): boolean {
  return zoneFormatter(timeZone) != null;
}

/** UTC epoch ms of the wall-clock reading of `ms` in the formatter's zone. */
function wallClockAsUtc(ms: number, fmt: Intl.DateTimeFormat): number {
  const parts: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour === 24 ? 0 : parts.hour,
    parts.minute,
    parts.second
  );
}

function zoneOffsetMs(ms: number, fmt: Intl.DateTimeFormat): number {
  const floored = Math.floor(ms / 1000) * 1000;
  return wallClockAsUtc(floored, fmt) - floored;
}

/** Calendar date of an instant, as seen in the zone (or runtime-local). */
function calendarDateOf(d: Date, fmt: Intl.DateTimeFormat | null): CalendarDate {
  if (!fmt) return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() };
  const wall = new Date(wallClockAsUtc(d.getTime(), fmt));
  return { y: wall.getUTCFullYear(), m: wall.getUTCMonth(), d: wall.getUTCDate() };
}

/** Instant at `minutes` past midnight on a calendar date in the zone. */
function atMinutes(date: CalendarDate, minutes: number, fmt: Intl.DateTimeFormat | null): Date {
  if (!fmt) return new Date(date.y, date.m, date.d, 0, minutes, 0, 0);
  const guess = Date.UTC(date.y, date.m, date.d, 0, minutes);
  const first = zoneOffsetMs(guess - zoneOffsetMs(guess, fmt), fmt);
  let ms = guess - first;
  // Re-check once around DST transitions.
  const second = zoneOffsetMs(ms, fmt);
  if (second !== first) ms = guess - second;
  return new Date(ms);
}

function nextCalendarDate(date: CalendarDate): CalendarDate {
  const x = new Date(Date.UTC(date.y, date.m, date.d + 1));
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate() };
}

function calendarKey(date: CalendarDate): number {
  return Date.UTC(date.y, date.m, date.d);
}

function weekdayOf(date: CalendarDate): number {
  return new Date(calendarKey(date)).getUTCDay();
}

/** Round a duration up to the next grid step (minimum one step). */
export function roundUpToGrid(minutes: number, grid = SCHEDULE_GRID_MINUTES): number {
  const safe = Math.max(grid, minutes);
  return Math.ceil(safe / grid) * grid;
}

/** Snap a wall-clock time up to the next grid mark. */
export function ceilToGrid(d: Date, grid = SCHEDULE_GRID_MINUTES): Date {
  const x = new Date(d);
  x.setSeconds(0, 0);
  const mins = x.getHours() * 60 + x.getMinutes();
  const rem = mins % grid;
  if (rem === 0) return x;
  x.setMinutes(x.getMinutes() + (grid - rem));
  return x;
}

/** Snap a wall-clock time down to the previous grid mark. */
export function floorToGrid(d: Date, grid = SCHEDULE_GRID_MINUTES): Date {
  const x = new Date(d);
  x.setSeconds(0, 0);
  const mins = x.getHours() * 60 + x.getMinutes();
  const rem = mins % grid;
  if (rem === 0) return x;
  x.setMinutes(x.getMinutes() - rem);
  return x;
}

function overlaps(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function mergeBusy(blocks: BusyBlock[]): BusyBlock[] {
  if (blocks.length === 0) return [];
  const sorted = [...blocks].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: BusyBlock[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/** Build free intervals inside work hours, excluding busy blocks. */
export function freeSlots(
  from: Date,
  to: Date,
  busy: BusyBlock[],
  prefs: SchedulerPrefs
): BusyBlock[] {
  const { workHours, bufferMinutes } = prefs;
  const bufferedBusy = mergeBusy(
    busy.map((b) => ({
      start: new Date(b.start.getTime() - bufferMinutes * MS_PER_MIN),
      end: new Date(b.end.getTime() + bufferMinutes * MS_PER_MIN),
    }))
  );

  const free: BusyBlock[] = [];
  const fmt = zoneFormatter(workHours.timezone);
  let day = calendarDateOf(from, fmt);
  const endKey = calendarKey(calendarDateOf(to, fmt));

  for (; calendarKey(day) <= endKey; day = nextCalendarDate(day)) {
    const dow = weekdayOf(day);
    if (workHours.days.includes(dow)) {
      const hours = hoursForDay(workHours, dow);
      const dayStart = atMinutes(day, hours.startMinutes, fmt);
      const dayEnd = atMinutes(day, hours.endMinutes, fmt);
      const windows: BusyBlock[] = [];

      if (
        hours.breakStartMinutes != null &&
        hours.breakEndMinutes != null &&
        hours.breakStartMinutes < hours.breakEndMinutes
      ) {
        // Clamp the break to the working day: a break outside these hours
        // (e.g. default 12–13 lunch with 14:00–17:00 hours) must not widen it.
        const breakStart = atMinutes(day, hours.breakStartMinutes, fmt);
        const breakEnd = atMinutes(day, hours.breakEndMinutes, fmt);
        windows.push({
          start: dayStart,
          end: breakStart < dayEnd ? breakStart : dayEnd,
        });
        windows.push({
          start: breakEnd > dayStart ? breakEnd : dayStart,
          end: dayEnd,
        });
      } else {
        windows.push({ start: dayStart, end: dayEnd });
      }

      for (const win of windows) {
        const winStart = win.start < from ? from : win.start;
        const winEnd = win.end > to ? to : win.end;
        if (winStart >= winEnd) continue;

        const dayBusy = bufferedBusy
          .filter((b) => overlaps(b.start, b.end, winStart, winEnd))
          .map((b) => ({
            start: b.start < winStart ? winStart : b.start,
            end: b.end > winEnd ? winEnd : b.end,
          }))
          .sort((a, b) => a.start.getTime() - b.start.getTime());

        let cursor = winStart;
        for (const b of dayBusy) {
          if (b.start > cursor) {
            free.push({ start: cursor, end: b.start });
          }
          if (b.end > cursor) cursor = b.end;
        }
        if (cursor < winEnd) {
          free.push({ start: cursor, end: winEnd });
        }
      }
    }
  }

  return free.filter((s) => s.end.getTime() - s.start.getTime() >= prefs.minChunkMinutes * MS_PER_MIN);
}

function sortTasks(tasks: SchedulableTask[]): SchedulableTask[] {
  return [...tasks].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    // Preserve manual agenda drag order within the same priority.
    const aPos = a.position ?? Number.MAX_SAFE_INTEGER;
    const bPos = b.position ?? Number.MAX_SAFE_INTEGER;
    if (aPos !== bPos) return aPos - bPos;
    const aDue = a.dueAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const bDue = b.dueAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });
}

function takeFromSlots(
  slots: BusyBlock[],
  neededMinutes: number,
  minChunk: number,
  allowSplit: boolean
): { placements: BusyBlock[]; remainingSlots: BusyBlock[] } | null {
  const grid = SCHEDULE_GRID_MINUTES;
  const neededMs = roundUpToGrid(neededMinutes, grid) * MS_PER_MIN;
  const minMs = roundUpToGrid(Math.max(minChunk, grid), grid) * MS_PER_MIN;
  const remaining = slots.map((s) => ({ ...s }));

  if (!allowSplit) {
    for (let i = 0; i < remaining.length; i++) {
      const s = remaining[i];
      const start = ceilToGrid(s.start, grid);
      if (start >= s.end) continue;
      const dur = s.end.getTime() - start.getTime();
      if (dur >= neededMs) {
        const end = new Date(start.getTime() + neededMs);
        const next = [...remaining];
        if (end.getTime() < s.end.getTime()) {
          next[i] = { start: end, end: s.end };
        } else {
          next.splice(i, 1);
        }
        return { placements: [{ start, end }], remainingSlots: next };
      }
    }
    return null;
  }

  // Split across slots, always starting on a grid mark.
  let left = neededMs;
  const placements: BusyBlock[] = [];
  const next: BusyBlock[] = [];

  for (const s of remaining) {
    if (left <= 0) {
      next.push(s);
      continue;
    }
    const start = ceilToGrid(s.start, grid);
    if (start >= s.end) {
      next.push(s);
      continue;
    }
    const dur = s.end.getTime() - start.getTime();
    if (dur < minMs && left > dur) {
      next.push(s);
      continue;
    }
    const takeRaw = Math.min(dur, left);
    const take = Math.floor(takeRaw / (grid * MS_PER_MIN)) * (grid * MS_PER_MIN);
    if (take < minMs && take < left) {
      next.push(s);
      continue;
    }
    if (take <= 0) {
      next.push(s);
      continue;
    }
    const end = new Date(start.getTime() + take);
    placements.push({ start, end });
    left -= take;
    if (end.getTime() < s.end.getTime()) {
      next.push({ start: end, end: s.end });
    }
  }

  if (left > 0) return null;
  return { placements, remainingSlots: next };
}

function subtractInterval(slots: BusyBlock[], start: Date, end: Date): BusyBlock[] {
  if (end.getTime() <= start.getTime()) return slots;
  const out: BusyBlock[] = [];
  for (const s of slots) {
    if (end <= s.start || start >= s.end) {
      out.push(s);
      continue;
    }
    if (s.start < start) out.push({ start: s.start, end: start });
    if (s.end > end) out.push({ start: end, end: s.end });
  }
  return out;
}

/** Remove a trailing gap after each placement so the next task cannot butt up against it. */
function applyBufferAfterPlacements(
  slots: BusyBlock[],
  placements: BusyBlock[],
  bufferMinutes: number
): BusyBlock[] {
  if (bufferMinutes <= 0 || placements.length === 0) return slots;
  const bufferMs = bufferMinutes * MS_PER_MIN;
  let next = slots;
  for (const p of placements) {
    const gapEnd = new Date(p.end.getTime() + bufferMs);
    next = subtractInterval(next, p.end, gapEnd);
  }
  return next;
}

function mergeWorkHours(base: WorkHours, override?: WorkHours | null): WorkHours {
  if (!override) return base;
  return {
    days: override.days?.length ? override.days : base.days,
    startMinutes: override.startMinutes ?? base.startMinutes,
    endMinutes: override.endMinutes ?? base.endMinutes,
    breakStartMinutes:
      override.breakStartMinutes !== undefined
        ? override.breakStartMinutes
        : base.breakStartMinutes,
    breakEndMinutes:
      override.breakEndMinutes !== undefined ? override.breakEndMinutes : base.breakEndMinutes,
    dayHours:
      override.dayHours !== undefined && override.dayHours !== null
        ? override.dayHours
        : base.dayHours,
    timezone: override.timezone ?? base.timezone,
  };
}

/**
 * Greedy Motion-style packer: priority → due date → created,
 * earliest free slots within work hours.
 */
export function packSchedule(
  tasks: SchedulableTask[],
  busy: BusyBlock[],
  now: Date,
  prefs: SchedulerPrefs
): ScheduleResult {
  const planningEnd = addDays(now, prefs.planningDays);
  // Start packing from the next grid mark so nothing lands off-grid.
  const packFrom = ceilToGrid(now);

  const placements: Placement[] = [];
  const unplaced: ScheduleResult["unplaced"] = [];

  // Locked tasks occupy their windows and are reported as placements
  const lockedBusy: BusyBlock[] = [];
  for (const t of tasks) {
    if (t.locked && t.lockedStart && t.lockedEnd) {
      placements.push({
        taskId: t.id,
        start: t.lockedStart,
        end: t.lockedEnd,
        atRisk: t.dueAt ? t.lockedEnd > t.dueAt : false,
      });
      lockedBusy.push({ start: t.lockedStart, end: t.lockedEnd });
    }
  }

  const placedBusy: BusyBlock[] = [...lockedBusy];

  const candidates = sortTasks(
    tasks.filter((t) => !t.locked && t.estimateMinutes > 0)
  );

  for (const task of candidates) {
    const taskPrefs: SchedulerPrefs = {
      ...prefs,
      workHours: mergeWorkHours(prefs.workHours, task.workHours),
    };
    let slots = freeSlots(packFrom, planningEnd, [...busy, ...placedBusy], taskPrefs);
    slots = applyBufferAfterPlacements(slots, placedBusy, prefs.bufferMinutes);

    const allowSplit = task.allowSplit ?? true;
    const taken = takeFromSlots(
      slots,
      task.estimateMinutes,
      prefs.minChunkMinutes,
      allowSplit
    );

    if (!taken) {
      const atRisk = task.dueAt ? task.dueAt < planningEnd : true;
      unplaced.push({
        taskId: task.id,
        reason: "no_slot",
        atRisk,
      });
      continue;
    }

    for (const p of taken.placements) {
      const atRisk = Boolean(task.dueAt && p.end > task.dueAt);
      placements.push({
        taskId: task.id,
        start: p.start,
        end: p.end,
        atRisk,
      });
      placedBusy.push({ start: p.start, end: p.end });
    }
  }

  return { placements, unplaced };
}

export const DEFAULT_PREFS: SchedulerPrefs = {
  workHours: {
    days: [1, 2, 3, 4, 5],
    startMinutes: 9 * 60,
    endMinutes: 17 * 60,
    breakStartMinutes: 12 * 60,
    breakEndMinutes: 13 * 60,
  },
  planningDays: 14,
  minChunkMinutes: 15,
  bufferMinutes: 5,
};

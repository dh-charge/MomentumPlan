import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  packSchedule,
  freeSlots,
  DEFAULT_PREFS,
  type SchedulableTask,
  type BusyBlock,
} from "./index.js";

describe("freeSlots", () => {
  it("excludes busy blocks within work hours", () => {
    // Monday 2026-07-27
    const from = new Date(2026, 6, 27, 9, 0);
    const to = new Date(2026, 6, 27, 17, 0);
    const busy: BusyBlock[] = [
      { start: new Date(2026, 6, 27, 10, 0), end: new Date(2026, 6, 27, 11, 0) },
    ];
    const slots = freeSlots(from, to, busy, DEFAULT_PREFS);
    assert.ok(slots.length >= 2);
    assert.ok(slots.every((s) => s.end > s.start));
  });
});

describe("packSchedule", () => {
  it("places higher priority tasks first", () => {
    const now = new Date(2026, 6, 27, 9, 0);
    const tasks: SchedulableTask[] = [
      {
        id: "low",
        priority: 1,
        estimateMinutes: 60,
        dueAt: null,
        locked: false,
        createdAt: now,
      },
      {
        id: "high",
        priority: 5,
        estimateMinutes: 60,
        dueAt: null,
        locked: false,
        createdAt: now,
      },
    ];
    const result = packSchedule(tasks, [], now, DEFAULT_PREFS);
    const high = result.placements.find((p) => p.taskId === "high");
    const low = result.placements.find((p) => p.taskId === "low");
    assert.ok(high && low);
    assert.ok(high.start.getTime() <= low.start.getTime());
  });

  it("leaves a buffer gap after each packed task", () => {
    const now = new Date(2026, 6, 27, 9, 0);
    const tasks: SchedulableTask[] = [
      {
        id: "a",
        priority: 5,
        estimateMinutes: 60,
        dueAt: null,
        locked: false,
        createdAt: now,
      },
      {
        id: "b",
        priority: 4,
        estimateMinutes: 60,
        dueAt: null,
        locked: false,
        createdAt: now,
      },
    ];
    const result = packSchedule(tasks, [], now, { ...DEFAULT_PREFS, bufferMinutes: 15 });
    const a = result.placements.find((p) => p.taskId === "a");
    const b = result.placements.find((p) => p.taskId === "b");
    assert.ok(a && b);
    const gapMs = b.start.getTime() - a.end.getTime();
    assert.ok(gapMs >= 15 * 60_000, `expected >=15m gap, got ${gapMs / 60_000}m`);
  });

  it("marks at-risk when placement is after due date", () => {
    const now = new Date(2026, 6, 27, 9, 0);
    const tasks: SchedulableTask[] = [
      {
        id: "late",
        priority: 3,
        estimateMinutes: 120,
        dueAt: new Date(2026, 6, 27, 10, 0),
        locked: false,
        createdAt: now,
      },
    ];
    // Busy until 11 so task starts after due
    const busy: BusyBlock[] = [
      { start: new Date(2026, 6, 27, 9, 0), end: new Date(2026, 6, 27, 11, 0) },
    ];
    const result = packSchedule(tasks, busy, now, DEFAULT_PREFS);
    const p = result.placements.find((x) => x.taskId === "late");
    assert.ok(p);
    assert.equal(p.atRisk, true);
  });
});

const MIN = 60_000;
const task = (id: string, over: Partial<SchedulableTask> = {}): SchedulableTask => ({
  id,
  priority: 3,
  estimateMinutes: 60,
  dueAt: null,
  locked: false,
  createdAt: new Date(0),
  ...over,
});
const noBuffer = { ...DEFAULT_PREFS, bufferMinutes: 0 };

describe("time zones", () => {
  it("resolves work hours in the configured zone, not the runtime zone", () => {
    // Monday 27 Jul 2026, 00:00 UTC. Sydney is UTC+10 in July, so its Monday
    // 9:00–12:00 morning is Sunday 23:00 UTC → Monday 02:00 UTC.
    const from = new Date(Date.UTC(2026, 6, 26, 12));
    const to = new Date(Date.UTC(2026, 6, 27, 12));
    const prefs = {
      ...noBuffer,
      workHours: { ...DEFAULT_PREFS.workHours, timezone: "Australia/Sydney" },
    };
    const slots = freeSlots(from, to, [], prefs);
    assert.equal(slots[0].start.toISOString(), "2026-07-26T23:00:00.000Z");
    assert.equal(slots[0].end.toISOString(), "2026-07-27T02:00:00.000Z"); // lunch at 12
    assert.equal(slots[1].start.toISOString(), "2026-07-27T03:00:00.000Z");
    assert.equal(slots[1].end.toISOString(), "2026-07-27T07:00:00.000Z");
  });

  it("keeps 9:00 local across a DST change", () => {
    // US clocks spring forward on Sunday 8 Mar 2026.
    const prefs = {
      ...noBuffer,
      workHours: { ...DEFAULT_PREFS.workHours, timezone: "America/New_York" },
    };
    const before = freeSlots(
      new Date(Date.UTC(2026, 2, 6, 5)),
      new Date(Date.UTC(2026, 2, 6, 23)),
      [],
      prefs
    );
    const after = freeSlots(
      new Date(Date.UTC(2026, 2, 9, 4)),
      new Date(Date.UTC(2026, 2, 9, 23)),
      [],
      prefs
    );
    assert.equal(before[0].start.toISOString(), "2026-03-06T14:00:00.000Z"); // EST
    assert.equal(after[0].start.toISOString(), "2026-03-09T13:00:00.000Z"); // EDT
  });

  it("uses the zone's weekday, not the UTC weekday", () => {
    // Fri 31 Jul 2026 20:00 UTC is already Saturday in Auckland (UTC+12).
    const prefs = {
      ...noBuffer,
      workHours: { ...DEFAULT_PREFS.workHours, timezone: "Pacific/Auckland" },
    };
    const slots = freeSlots(
      new Date(Date.UTC(2026, 6, 31, 12)), // Sat 00:00 Auckland
      new Date(Date.UTC(2026, 7, 2, 11, 59)), // Sun 23:59 Auckland
      [],
      prefs
    );
    assert.equal(slots.length, 0);
  });

  it("falls back to runtime-local time for unknown zones", () => {
    const from = new Date(2026, 6, 27, 0, 0);
    const to = new Date(2026, 6, 27, 23, 0);
    const local = freeSlots(from, to, [], noBuffer);
    const bogus = freeSlots(from, to, [], {
      ...noBuffer,
      workHours: { ...DEFAULT_PREFS.workHours, timezone: "Not/AZone" },
    });
    assert.deepEqual(bogus, local);
    assert.equal(local[0].start.getHours(), 9);
  });
});

describe("packing behaviour", () => {
  const monday9 = new Date(2026, 6, 27, 9, 0);

  it("splits a long task around lunch", () => {
    const r = packSchedule([task("big", { estimateMinutes: 240 })], [], monday9, noBuffer);
    const ps = r.placements.filter((p) => p.taskId === "big");
    assert.equal(ps.length, 2);
    assert.equal(ps[0].start.getHours(), 9);
    assert.equal(ps[0].end.getHours(), 12);
    assert.equal(ps[1].start.getHours(), 13);
    assert.equal(ps[1].end.getHours(), 14);
  });

  it("moves an unsplittable task to the first slot it fits in whole", () => {
    const r = packSchedule(
      [task("whole", { estimateMinutes: 240, allowSplit: false })],
      [],
      monday9,
      noBuffer
    );
    assert.equal(r.placements.length, 1);
    assert.equal(r.placements[0].start.getHours(), 13);
    assert.equal(r.placements[0].end.getHours(), 17);
  });

  it("treats locked tasks as busy and reports them as placements", () => {
    const lockedStart = new Date(2026, 6, 27, 9, 0);
    const lockedEnd = new Date(2026, 6, 27, 10, 0);
    const r = packSchedule(
      [task("locked", { locked: true, lockedStart, lockedEnd }), task("free")],
      [],
      monday9,
      noBuffer
    );
    const free = r.placements.find((p) => p.taskId === "free")!;
    assert.ok(r.placements.some((p) => p.taskId === "locked" && p.start === lockedStart));
    assert.ok(free.start >= lockedEnd);
  });

  it("skips non-work days", () => {
    const saturday = new Date(2026, 7, 1, 9, 0);
    const r = packSchedule([task("t")], [], saturday, noBuffer);
    assert.equal(r.placements[0].start.getDay(), 1); // Monday
  });

  it("honours per-task work hours", () => {
    const r = packSchedule(
      [
        task("evening", {
          workHours: { days: [1], startMinutes: 18 * 60, endMinutes: 20 * 60 },
        }),
      ],
      [],
      monday9,
      noBuffer
    );
    assert.equal(r.placements[0].start.getHours(), 18);
  });

  it("reports tasks that do not fit in the planning window", () => {
    const r = packSchedule(
      [task("huge", { estimateMinutes: 60 * 100, allowSplit: true })],
      [],
      monday9,
      { ...noBuffer, planningDays: 1 }
    );
    assert.equal(r.placements.length, 0);
    assert.deepEqual(r.unplaced, [{ taskId: "huge", reason: "no_slot", atRisk: true }]);
  });

  it("snaps placements to the 5-minute grid", () => {
    const now = new Date(2026, 6, 27, 9, 2, 30);
    const r = packSchedule([task("a", { estimateMinutes: 22 }), task("b")], [], now, noBuffer);
    for (const p of r.placements) {
      assert.equal(p.start.getMinutes() % 5, 0);
      assert.equal(p.start.getSeconds(), 0);
      assert.equal((p.end.getTime() - p.start.getTime()) % (5 * MIN), 0);
    }
  });

  it("ignores a lunch break that falls outside work hours", () => {
    const prefs = {
      ...noBuffer,
      workHours: { ...DEFAULT_PREFS.workHours, startMinutes: 14 * 60 },
    };
    const slots = freeSlots(new Date(2026, 6, 27, 0), new Date(2026, 6, 27, 23), [], prefs);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].start.getHours(), 14);
    assert.equal(slots[0].end.getHours(), 17);
  });

  it("applies per-day hour overrides", () => {
    const prefs = {
      ...noBuffer,
      workHours: {
        ...DEFAULT_PREFS.workHours,
        dayHours: { 1: { startMinutes: 7 * 60, endMinutes: 11 * 60, breakStartMinutes: null } },
      },
    };
    const slots = freeSlots(new Date(2026, 6, 27, 0), new Date(2026, 6, 27, 23), [], prefs);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].start.getHours(), 7);
    assert.equal(slots[0].end.getHours(), 11);
  });
});

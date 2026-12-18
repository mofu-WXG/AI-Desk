import test from "node:test";
import assert from "node:assert/strict";
import {
  formatCountdownDigits,
  formatRelativeRemaining,
  resolveDeskFloatingTimer,
} from "../dist-test/src/lib/floating-timer.js";
import { isVoiceReminderSummary, isVoiceSnapshot } from "../dist-test/src/lib/api.js";

const NOW_MS = Date.parse("2026-12-18T13:05:00.000Z"); // 21:05:00 Beijing

function makeReminder(overrides = {}) {
  return {
    id: "rem-1",
    kind: "reminder",
    label: "关火倒计时",
    fireAt: new Date(NOW_MS + 18 * 60_000).toISOString(),
    status: "scheduled",
    ringCount: 0,
    maxRepeats: 10,
    repeatIntervalSec: 15,
    nextRingAt: null,
    createdAt: new Date(NOW_MS).toISOString(),
    ...overrides,
  };
}

function makeVoice(overrides = {}) {
  return {
    state: "idle",
    wakeWordEnabled: true,
    wakeWord: "你好小桌",
    micPermission: "granted",
    speechPermission: "granted",
    inputDeviceName: "USB Mic",
    llmStatus: "configured",
    llmModel: "deepseek-chat",
    liveTranscript: null,
    lastUpdatedAt: new Date(NOW_MS).toISOString(),
    turns: [],
    activeRemindersCount: 0,
    nextReminder: null,
    ringingReminder: null,
    ...overrides,
  };
}

test("returns null when there are no active reminders", () => {
  assert.equal(resolveDeskFloatingTimer(undefined, NOW_MS, true), null);
  assert.equal(resolveDeskFloatingTimer(makeVoice(), NOW_MS, true), null);
});

test("progresses cleanly through calm, warming, sprint, final and ringing stages", () => {
  const createdAt = new Date(NOW_MS - 18_000).toISOString();

  // > 5 min => calm top_center pill, no dim
  const calm = resolveDeskFloatingTimer(
    makeVoice({ nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 1062_000).toISOString(), createdAt }) }),
    NOW_MS,
    true,
  );
  assert.ok(calm);
  assert.equal(calm.stage, "calm");
  assert.equal(calm.placement, "top_center");
  assert.equal(calm.dimLevel, "none");
  assert.equal(calm.digits, "17:42");
  assert.equal(calm.disconnected, false);

  // 1..5 min => warming top_center pill, no dim
  const warming = resolveDeskFloatingTimer(
    makeVoice({ nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 158_000).toISOString(), createdAt }) }),
    NOW_MS,
    true,
  );
  assert.ok(warming);
  assert.equal(warming.stage, "warming");
  assert.equal(warming.placement, "top_center");
  assert.equal(warming.dimLevel, "none");
  assert.equal(warming.digits, "02:38");

  // 10..60s => sprint floating card, light dim
  const sprint = resolveDeskFloatingTimer(
    makeVoice({ nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 36_000).toISOString(), createdAt }) }),
    NOW_MS,
    true,
  );
  assert.ok(sprint);
  assert.equal(sprint.stage, "sprint");
  assert.equal(sprint.placement, "top_center");
  assert.equal(sprint.dimLevel, "light");
  assert.equal(sprint.digits, "00:36");

  // <= 10s => final center_focus card, strong dim
  const final7 = resolveDeskFloatingTimer(
    makeVoice({ nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 7_000).toISOString(), createdAt }) }),
    NOW_MS,
    true,
  );
  assert.ok(final7);
  assert.equal(final7.stage, "final");
  assert.equal(final7.placement, "center_focus");
  assert.equal(final7.dimLevel, "strong");
  assert.equal(final7.digits, "07");

  // 0s while still scheduled => NEVER fabricates ringing before server confirms
  const zeroScheduled = resolveDeskFloatingTimer(
    makeVoice({ nextReminder: makeReminder({ fireAt: new Date(NOW_MS).toISOString(), createdAt }) }),
    NOW_MS,
    true,
  );
  assert.ok(zeroScheduled);
  assert.equal(zeroScheduled.stage, "final");
  assert.equal(zeroScheduled.digits, "00");
  assert.match(zeroScheduled.subText, /等待服务确认/);

  // Confirmed ringing => ringing center_focus card, strong dim
  const ringing = resolveDeskFloatingTimer(
    makeVoice({
      ringingReminder: makeReminder({
        status: "ringing",
        ringCount: 2,
        nextRingAt: new Date(NOW_MS + 15_000).toISOString(),
        fireAt: new Date(NOW_MS - 15_000).toISOString(),
      }),
    }),
    NOW_MS,
    true,
  );
  assert.ok(ringing);
  assert.equal(ringing.stage, "ringing");
  assert.equal(ringing.placement, "center_focus");
  assert.equal(ringing.dimLevel, "strong");
  assert.equal(ringing.digits, "00:00");
  assert.equal(ringing.subText, "第 2/10 次响铃");
  assert.equal(ringing.progressPct, 100);
});

test("distant alarms display Beijing target clock and relative remaining time", () => {
  // Tomorrow 07:00 Beijing = 2026-12-18T23:00:00.000Z (9h55m from 21:05 Beijing)
  const alarm = makeReminder({
    kind: "alarm",
    label: "起床闹钟",
    fireAt: "2026-12-18T23:00:00.000Z",
  });
  const model = resolveDeskFloatingTimer(makeVoice({ nextReminder: alarm }), NOW_MS, true);
  assert.ok(model);
  assert.equal(model.stage, "calm");
  assert.equal(model.digits, "07:00");
  assert.match(model.subText, /明天 9时55分后/);
});

test("avoids top-center when DeskVisionOverlay is active except for final/ringing focus", () => {
  const voice = makeVoice({
    nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 600_000).toISOString() }),
  });
  const calmAvoid = resolveDeskFloatingTimer(voice, NOW_MS, true, true);
  assert.equal(calmAvoid?.placement, "bottom_center");

  const finalVoice = makeVoice({
    nextReminder: makeReminder({ fireAt: new Date(NOW_MS + 5_000).toISOString() }),
  });
  const finalFocus = resolveDeskFloatingTimer(finalVoice, NOW_MS, true, true);
  assert.equal(finalFocus?.placement, "center_focus");
});

test("disconnected state freezes countdown at disconnect moment without rewinding and labels cached ringing", () => {
  // 10-minute timer created 9m50s ago; voice.lastUpdatedAt is stale from creation time,
  // while disconnect happened when 10s remained (frozenAtMs = NOW_MS - 20s).
  const frozenAtMs = NOW_MS - 20_000;
  const voice = makeVoice({
    lastUpdatedAt: new Date(frozenAtMs - 590_000).toISOString(),
    nextReminder: makeReminder({ fireAt: new Date(frozenAtMs + 10_000).toISOString() }),
  });
  const offline = resolveDeskFloatingTimer(voice, NOW_MS, false, false, frozenAtMs);
  assert.ok(offline);
  assert.equal(offline.disconnected, true);
  assert.notEqual(offline.stage, "ringing");
  assert.equal(offline.remainingSec, 10);
  assert.equal(offline.digits, "00:10");
  assert.match(offline.subText, /连接中断/);

  // Cached ringing reminder while offline must display last-known ringing status instead of 00:01 or live ringing.
  const cachedRinging = makeReminder({
    status: "ringing",
    ringCount: 2,
    fireAt: new Date(frozenAtMs - 15_000).toISOString(),
    nextRingAt: new Date(frozenAtMs + 15_000).toISOString(),
  });
  const offlineRing = resolveDeskFloatingTimer(
    makeVoice({ ringingReminder: cachedRinging, activeReminders: [cachedRinging] }),
    NOW_MS,
    false,
    false,
    frozenAtMs,
  );
  assert.ok(offlineRing);
  assert.notEqual(offlineRing.stage, "ringing");
  assert.equal(offlineRing.digits, "00:00");
  assert.match(offlineRing.subText, /上次响铃 2\/10/);
  assert.match(offlineRing.items[0].timeText, /上次响铃 2\/10/);
});

test("multi-reminder list sorts ringing first, preserves server tie order, and tracks hiddenCount", () => {
  const tiedAt = new Date(NOW_MS + 900_000).toISOString();
  const zFirst = makeReminder({ id: "z-first", label: "先建的关火", fireAt: tiedAt });
  const aSecond = makeReminder({ id: "a-second", label: "后建的喝水", fireAt: tiedAt });
  const rLater = makeReminder({ id: "later", label: "晚间复盘", fireAt: new Date(NOW_MS + 3_000_000).toISOString() });
  const rRinging = makeReminder({
    id: "ringing-now",
    label: "开会",
    status: "ringing",
    ringCount: 1,
    fireAt: new Date(NOW_MS - 5_000).toISOString(),
    nextRingAt: new Date(NOW_MS + 10_000).toISOString(),
  });
  const model = resolveDeskFloatingTimer(
    makeVoice({
      activeRemindersCount: 14,
      ringingReminder: rRinging,
      nextReminder: zFirst,
      activeReminders: [rRinging, zFirst, aSecond, rLater],
    }),
    NOW_MS,
    true,
  );
  assert.ok(model);
  assert.equal(model.primary.id, "ringing-now");
  assert.deepEqual(model.items.map((item) => item.id), ["ringing-now", "z-first", "a-second", "later"]);
  assert.equal(model.totalCount, 14);
  assert.equal(model.extraCount, 13);
  assert.equal(model.hiddenCount, 10);
});

test("api validators accept createdAt and activeReminders and enforce nextRingAt consistency", () => {
  const valid = makeReminder();
  assert.equal(isVoiceReminderSummary(valid), true);
  assert.equal(isVoiceReminderSummary({ ...valid, createdAt: "bad-date" }), false);
  assert.equal(
    isVoiceSnapshot(
      makeVoice({
        activeRemindersCount: 1,
        activeReminders: [{ ...valid, nextRingAt: new Date(NOW_MS + 15_000).toISOString() }],
      }),
    ),
    false,
  );
  assert.equal(
    isVoiceSnapshot(
      makeVoice({
        activeRemindersCount: 1,
        activeReminders: [{ ...valid, status: "ringing", ringCount: 1, nextRingAt: null }],
      }),
    ),
    false,
  );
  assert.equal(
    isVoiceSnapshot(
      makeVoice({
        activeRemindersCount: 1,
        activeReminders: [
          {
            ...valid,
            status: "ringing",
            ringCount: 1,
            nextRingAt: new Date(NOW_MS + 15_000).toISOString(),
          },
        ],
      }),
    ),
    true,
  );
  assert.equal(
    isVoiceSnapshot(makeVoice({ activeRemindersCount: 1, nextReminder: valid, activeReminders: [valid] })),
    true,
  );
  assert.equal(
    isVoiceSnapshot(
      makeVoice({
        activeRemindersCount: 1,
        activeReminders: [{ ...valid, status: "cancelled" }],
      }),
    ),
    false,
  );
});

test("format helpers handle hours, minutes and seconds cleanly", () => {
  assert.equal(formatCountdownDigits(7), "00:07");
  assert.equal(formatCountdownDigits(1080), "18:00");
  assert.equal(formatCountdownDigits(3665), "1:01:05");
  assert.equal(formatRelativeRemaining(45), "45秒后");
  assert.equal(formatRelativeRemaining(600), "10分钟后");
  assert.equal(formatRelativeRemaining(7200), "2小时后");
});

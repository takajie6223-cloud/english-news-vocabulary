// Daily review badge, 20:00 reminder alarms, due summary, and lookup history recording
import { getSettings, getVocab, withLock } from '../lib/storage.js';
import {
  filterDue,
  countLearnedNewToday,
  countReviewedToday,
  applyDailyNewLimit,
  applyDailyReviewLimit,
} from '../lib/srs.js';
import { openSidePanel } from './site-injection.js';

const BADGE_ALARM = 'rvBadgeRefresh';
const REMINDER_ALARM = 'rvReviewReminder';
const LOOKUP_HISTORY_KEY = 'rvLookupHistory';
const LOOKUP_HISTORY_LOCAL_KEY = 'rvLookupHistoryLocal';
const LOOKUP_HISTORY_MAX = 20;

let badgeRefreshTimer = null;

export function computeDueSummary(list, settings) {
  const now = Date.now();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const t0 = start.getTime();
  const count = list.filter((x) => (x.updatedAt || x.createdAt) >= t0).length;
  const dueList = filterDue(list, now);
  const due = dueList.length;
  const limit = Number(settings && settings.dailyNewLimit) || 0;
  const revLimit = Number(settings && settings.dailyReviewLimit) || 0;
  const learnedNewToday = countLearnedNewToday(list, now);
  const reviewedToday = countReviewedToday(list, now);
  let q = limit > 0 ? applyDailyNewLimit(dueList, limit, learnedNewToday, now) : dueList;
  if (revLimit > 0) q = applyDailyReviewLimit(q, revLimit, reviewedToday);
  const dueQueueCount = q.length;
  return {
    count,
    due,
    dueQueueCount,
    total: list.length,
    dailyNewLimit: limit,
    dailyReviewLimit: revLimit,
    learnedNewToday,
    reviewedToday,
  };
}

export async function updateBadge() {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    const [list, settings] = await Promise.all([
      getVocab(),
      getSettings().catch(() => ({})),
    ]);
    const due = computeDueSummary(list, settings).dueQueueCount;
    await chrome.action.setBadgeBackgroundColor({ color: '#FA6400' });
    await chrome.action.setBadgeText({ text: due > 0 ? String(Math.min(due, 99)) : '' });
  } catch (_) {}
}

export function scheduleBadgeRefresh() {
  if (badgeRefreshTimer) clearTimeout(badgeRefreshTimer);
  badgeRefreshTimer = setTimeout(() => { updateBadge(); }, 3000);
}

function ensureAlarm(name, alarmInfo) {
  try {
    if (!chrome.alarms || !chrome.alarms.create) return;
    if (typeof chrome.alarms.get === 'function') {
      let done = false;
      const handleExisting = (existing) => {
        if (done) return;
        done = true;
        if (!existing) {
          try { chrome.alarms.create(name, alarmInfo); } catch (_) {}
        }
      };
      const maybe = chrome.alarms.get(name, handleExisting);
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(handleExisting).catch(() => {});
      }
    } else {
      chrome.alarms.create(name, alarmInfo);
    }
  } catch (_) {}
}

function nextReminderTime(hourRaw) {
  const hNum = Number(hourRaw);
  const hour = Number.isInteger(hNum) && hNum >= 0 && hNum <= 23 ? hNum : 20;
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t.getTime();
}

export async function syncReminderAlarm(settings) {
  try {
    if (!chrome.alarms) return;
    const st = settings || (await getSettings());
    if (st.reviewReminder) {
      if (chrome.alarms.create) chrome.alarms.create(REMINDER_ALARM, { when: nextReminderTime(st.reminderHour) });
    } else if (chrome.alarms.clear) {
      await chrome.alarms.clear(REMINDER_ALARM);
    }
  } catch (_) {}
}

export async function reviewReminderTick() {
  try {
    const settings = await getSettings();
    if (!settings.reviewReminder) {
      await syncReminderAlarm(settings);
      return;
    }
    if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(REMINDER_ALARM, { when: nextReminderTime(settings.reminderHour) });
    }
    if (!chrome.notifications || !chrome.notifications.create) return;
    const list = await getVocab();
    const due = computeDueSummary(list, settings).dueQueueCount;
    if (due <= 0) return;
    chrome.notifications.create(REMINDER_ALARM, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: '新闻取词生词本 · 复习提醒',
      message: '今天有 ' + due + ' 个词到期待复习，点击直接进入复习',
      priority: 1,
    });
  } catch (_) {}
}

export async function recordLookupHistory(w, persist = false) {
  if (!w) return;
  return withLock('history', async function () {
    try {
      if (chrome.storage && chrome.storage.session) {
        const o = await chrome.storage.session.get(LOOKUP_HISTORY_KEY);
        const arr = Array.isArray(o && o[LOOKUP_HISTORY_KEY]) ? o[LOOKUP_HISTORY_KEY].filter((x) => x !== w) : [];
        arr.unshift(w);
        if (arr.length > LOOKUP_HISTORY_MAX) arr.length = LOOKUP_HISTORY_MAX;
        await chrome.storage.session.set({ [LOOKUP_HISTORY_KEY]: arr });
      }
    } catch (_) {}
    if (persist === true) {
      try {
        const o2 = await chrome.storage.local.get(LOOKUP_HISTORY_LOCAL_KEY);
        const arr2 = Array.isArray(o2 && o2[LOOKUP_HISTORY_LOCAL_KEY]) ? o2[LOOKUP_HISTORY_LOCAL_KEY].filter((x) => x !== w) : [];
        arr2.unshift(w);
        if (arr2.length > LOOKUP_HISTORY_MAX) arr2.length = LOOKUP_HISTORY_MAX;
        await chrome.storage.local.set({ [LOOKUP_HISTORY_LOCAL_KEY]: arr2 });
      } catch (_) {}
    }
  });
}

export function initAlarmsAndBadge() {
  try {
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && (changes.vocab || changes.rvVocabRev)) scheduleBadgeRefresh();
        if (area === 'sync' && changes.settings) {
          scheduleBadgeRefresh();
          syncReminderAlarm().catch(() => {});
        }
      });
    }
  } catch (_) {}
  try {
    if (chrome.alarms) {
      ensureAlarm(BADGE_ALARM, { periodInMinutes: 60 });
      chrome.alarms.onAlarm.addListener((a) => {
        if (!a) return;
        if (a.name === BADGE_ALARM) updateBadge();
        if (a.name === REMINDER_ALARM) reviewReminderTick();
      });
    }
  } catch (_) {}
  try { syncReminderAlarm(); } catch (_) {}
  try {
    if (chrome.notifications && chrome.notifications.onClicked) {
      chrome.notifications.onClicked.addListener(() => {
        try {
          if (chrome.storage && chrome.storage.session) {
            chrome.storage.session.set({ rvReviewPending: Date.now() }).catch(() => {});
          }
        } catch (_) {}
        openSidePanel(null);
      });
    }
  } catch (_) {}
  try {
    if (chrome.runtime && chrome.runtime.onStartup) {
      chrome.runtime.onStartup.addListener(() => { try { updateBadge(); syncReminderAlarm(); } catch (_) {} });
    }
    if (chrome.runtime && chrome.runtime.onInstalled) {
      chrome.runtime.onInstalled.addListener(() => { try { updateBadge(); syncReminderAlarm(); } catch (_) {} });
    }
  } catch (_) {}
}

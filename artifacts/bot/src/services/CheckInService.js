/**
 * CheckInService — Daily Check-In & Streak System
 *
 * Rewards (Mental Coins only):
 *   Day 1 →  10 MC
 *   Day 2 →  15 MC
 *   Day 3 →  25 MC
 *   Day 4 →  40 MC
 *   Day 5 →  60 MC
 *   Day 6 →  90 MC
 *   Day 7 → 250 MC  🎉 Weekly Jackpot!
 *
 * Milestone bonuses (on top of daily reward):
 *   14-day streak → +450 MC  🏅 Two-Week Champion
 *   30-day streak → +1000 MC 🏆 Monthly Legend
 *   100-day streak → +2000 MC 💎 Centurion
 *
 * Streak resets to 1 if user misses a day.
 * Myanmar Time (UTC+6:30) is used as the day boundary.
 */

const CheckIn  = require('../models/CheckIn');
const User     = require('../models/User');
const { creditKS, creditCoin } = require('./WalletService');
const { auditLog } = require('./logger');

// ── Reward table (by day-in-streak, repeats every 7) ─────────────────────────
const DAILY_REWARD = [
  { coins: 10,  ks: 0,   label: 'Day 1' },   // index 0 → day 1
  { coins: 15,  ks: 0,   label: 'Day 2' },
  { coins: 25,  ks: 0,   label: 'Day 3' },
  { coins: 40,  ks: 0,   label: 'Day 4' },
  { coins: 60,  ks: 0,   label: 'Day 5' },
  { coins: 90,  ks: 0,   label: 'Day 6' },
  { coins: 250, ks: 0,   label: 'Day 7 🎉', milestone: true },  // index 6 → day 7
];

const MILESTONES = [
  { streak: 14,  coins: 450,  ks: 0, label: '🏅 Two-Week Champion!' },
  { streak: 30,  coins: 1000, ks: 0, label: '🏆 Monthly Legend!' },
  { streak: 100, coins: 2000, ks: 0, label: '💎 Centurion!' },
];

// ── Myanmar time helpers ──────────────────────────────────────────────────────
function getMSTDate(d = new Date()) {
  // UTC+6:30
  const offset = 6.5 * 60 * 60 * 1000;
  const mst = new Date(d.getTime() + offset);
  return mst.toISOString().slice(0, 10); // YYYY-MM-DD
}

function getMSTToday() { return getMSTDate(); }

function getMSTYesterday() {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return getMSTDate(yesterday);
}

// ── Get reward for a given streak day ────────────────────────────────────────
function getDayReward(streakDay) {
  const idx = (streakDay - 1) % 7;
  return DAILY_REWARD[idx];
}

// ── Streak helpers (pure, exported for tests) ────────────────────────────────
// A streak is "broken" only when there WAS a previous check-in and it was
// neither today nor yesterday. First-ever check-in (no last date) is not a
// broken streak.
function isStreakBrokenFor(lastCheckInDate, today, yesterday) {
  return !!lastCheckInDate && lastCheckInDate !== today && lastCheckInDate !== yesterday;
}

// Reward the NEXT check-in will earn, given the user's current state:
//  - already checked in today → tomorrow continues the streak (streak + 1)
//  - last check-in yesterday  → today continues the streak (streak + 1)
//  - streak broken / first-ever → next check-in restarts at Day 1
function nextRewardFor(user, today, yesterday, alreadyCheckedIn) {
  const streak = (user && user.checkInStreak) || 0;
  if (alreadyCheckedIn || (user && user.lastCheckInDate === yesterday)) {
    return getDayReward(streak + 1);
  }
  return getDayReward(1);
}

function assertCheckInAllowed(user) {
  const rights = user.restrictedRights || [];
  if (user.isBlocked || rights.includes('all') || rights.includes('checkin')) {
    const err = new Error('🚫 Your Daily Check-In rights are suspended.');
    err.code = 'restricted:checkin';
    throw err;
  }
}

// ── Check if user can check in today ─────────────────────────────────────────
async function getCheckInStatus(telegramId) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) return null;

  const today = getMSTToday();
  const yesterday = getMSTYesterday();
  const alreadyCheckedIn = await CheckIn.findOne({ userId: user._id, date: today });

  return {
    canCheckIn: !alreadyCheckedIn,
    alreadyCheckedIn: !!alreadyCheckedIn,
    streak: user.checkInStreak || 0,
    longestStreak: user.longestStreak || 0,
    totalCheckIns: user.totalCheckIns || 0,
    lastCheckInDate: user.lastCheckInDate || null,
    todayDate: today,
    isStreakBroken: !alreadyCheckedIn && isStreakBrokenFor(user.lastCheckInDate, today, yesterday),
    nextReward: nextRewardFor(user, today, yesterday, !!alreadyCheckedIn),
  };
}

// ── Perform check-in ──────────────────────────────────────────────────────────
// Order: create the day's record (unique userId+date index is the race
// backstop) → conditional user streak update (lastCheckInDate != today) →
// credit with a deterministic txId. Any failure after the record is created
// rolls back the record AND the streak fields, so a failed check-in does not
// burn the day; the txId makes a retry after a partial credit idempotent.
async function doCheckIn(telegramId) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) throw new Error('User not found');
  assertCheckInAllowed(user);

  const today     = getMSTToday();
  const yesterday = getMSTYesterday();

  // Snapshot pre-check-in streak fields (for rollback + broken-streak flag).
  // isStreakBroken must be computed BEFORE lastCheckInDate is overwritten.
  const prev = {
    checkInStreak:   user.checkInStreak || 0,
    longestStreak:   user.longestStreak || 0,
    totalCheckIns:   user.totalCheckIns || 0,
    lastCheckInDate: user.lastCheckInDate || null,
  };
  const lastDate = prev.lastCheckInDate;
  const streakBroken = isStreakBrokenFor(lastDate, today, yesterday);

  if (lastDate === today) throw new Error('already_checked_in');

  // Already checked in today?
  const existing = await CheckIn.findOne({ userId: user._id, date: today });
  if (existing) throw new Error('already_checked_in');

  // Calculate new streak
  let newStreak = 1;
  if (lastDate === yesterday) {
    newStreak = prev.checkInStreak + 1;
  }
  // else: first-ever or streak broken → (re)start at 1

  // Get daily reward
  const dayReward = getDayReward(newStreak);
  let totalCoins  = dayReward.coins;
  let totalKS     = dayReward.ks;
  let isMilestone = !!dayReward.milestone;
  let milestoneLabel = dayReward.milestone ? dayReward.label : null;

  // Check streak milestones
  const milestone = MILESTONES.find((m) => m.streak === newStreak);
  if (milestone) {
    totalCoins  += milestone.coins;
    totalKS     += milestone.ks;
    isMilestone  = true;
    milestoneLabel = milestone.label;
  }

  // Save check-in record. A concurrent check-in loses on the unique
  // (userId, date) index — map that to the normal already-checked-in outcome.
  let record;
  try {
    record = await CheckIn.create({
      userId:    user._id,
      telegramId,
      date:      today,
      streakDay: newStreak,
      coinReward: totalCoins,
      ksReward:   totalKS,
      isMilestone,
      milestoneLabel,
    });
  } catch (err) {
    if (err && err.code === 11000) throw new Error('already_checked_in');
    throw err;
  }

  let userUpdated = false;
  async function rollback() {
    // Remove the record so the day can be retried.
    await CheckIn.deleteOne({ _id: record._id }).catch((e) =>
      console.error('[CheckInService] record rollback failed', record._id, e.message));
    if (userUpdated) {
      // Restore streak fields, but only while the doc still shows today's
      // check-in (never clobber a newer state).
      await User.findOneAndUpdate(
        { _id: user._id, lastCheckInDate: today },
        { $set: { ...prev } }
      ).catch((e) =>
        console.error('[CheckInService] streak rollback failed', user._id, e.message));
    }
  }

  try {
    // Conditional streak update: only if today has not already been recorded
    // on the user doc. $ne also matches null/missing (first-ever check-in).
    const updated = await User.findOneAndUpdate(
      { _id: user._id, lastCheckInDate: { $ne: today } },
      {
        $set: {
          checkInStreak:   newStreak,
          lastCheckInDate: today,
          longestStreak:   Math.max(prev.longestStreak, newStreak),
        },
        $inc: { totalCheckIns: 1 },
      },
      { new: true }
    );
    if (!updated) {
      // Someone/something already recorded today on the user doc.
      await rollback();
      throw new Error('already_checked_in');
    }
    userUpdated = true;

    // Credit rewards. Deterministic txId per user+day: if a credit lands but
    // a later step fails and the user retries, WalletService returns the
    // original transaction instead of paying twice. KS uses a suffixed txId
    // so it is not mistaken for the coin credit's idempotency key.
    if (totalCoins > 0) {
      await creditCoin(user._id, totalCoins, {
        type: 'Bonus',
        note: `Daily check-in — Streak Day ${newStreak}`,
        txId: `checkin:${user._id}:${today}`,
      });
    }
    if (totalKS > 0) {
      await creditKS(user._id, totalKS, {
        type: 'Bonus',
        note: `Daily check-in milestone — Streak Day ${newStreak}`,
        txId: `checkin:${user._id}:${today}:ks`,
      });
    }
  } catch (err) {
    if (err.message !== 'already_checked_in') await rollback();
    throw err;
  }

  await auditLog(telegramId, 'DAILY_CHECKIN', record._id.toString(), 'CheckIn', {
    streakDay: newStreak,
    coins: totalCoins,
    ks: totalKS,
  });

  const updatedUser = await User.findById(user._id);

  return {
    streak:          newStreak,
    coinReward:      totalCoins,
    ksReward:        totalKS,
    isMilestone,
    milestoneLabel,
    isStreakBroken:  streakBroken,
    user:            updatedUser,
    nextReward:      getDayReward(newStreak + 1),
  };
}

// ── Get calendar data for a given month ──────────────────────────────────────
async function getMonthCalendar(telegramId, year, month) {
  const user = await User.findByTelegramId(telegramId);
  if (!user) return null;

  const records = await CheckIn.getMonthRecords(user._id, year, month);
  const checkedDays = new Set(records.map((r) => parseInt(r.date.split('-')[2])));

  const today     = getMSTToday();
  const todayDay  = parseInt(today.split('-')[2]);
  const todayMonth = parseInt(today.split('-')[1]);
  const todayYear  = parseInt(today.split('-')[0]);

  return { checkedDays, year, month, todayDay, todayMonth, todayYear };
}

// ── Build ASCII calendar ───────────────────────────────────────────────────────
function buildCalendar(year, month, checkedDays, todayDay, todayMonth, todayYear) {
  const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  const firstDay = new Date(year, month - 1, 1).getDay(); // 0=Sun
  const startOffset = firstDay === 0 ? 6 : firstDay - 1; // Mon-first offset
  const daysInMonth = new Date(year, month, 0).getDate();

  const isCurrentMonth = month === todayMonth && year === todayYear;

  let header = `📅 *${MONTH_NAMES[month]} ${year}*\n`;
  header += `\`${DAYS.join('  ')}\`\n`;

  let row = '`';
  let col = 0;

  // Padding for first week
  for (let i = 0; i < startOffset; i++) {
    row += '    ';
    col++;
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const isToday   = isCurrentMonth && day === todayDay;
    const checked   = checkedDays.has(day);
    const isPast    = isCurrentMonth ? day < todayDay : year < todayYear || (year === todayYear && month < todayMonth);

    let cell;
    if (checked)    cell = ' ✅';
    else if (isToday) cell = ' 📍';
    else if (isPast)  cell = ' 🔲';
    else              cell = ` ${String(day).padStart(2)}`;

    row += cell + ' ';
    col++;

    if (col === 7) {
      row += '`\n`';
      col = 0;
    }
  }

  // Pad last row
  while (col > 0 && col < 7) {
    row += '    ';
    col++;
  }
  row += '`';

  return header + row;
}

// ── Get upcoming rewards preview ──────────────────────────────────────────────
function getRewardPreview(currentStreak) {
  const lines = [];
  for (let i = 1; i <= 7; i++) {
    const r = getDayReward(i);
    const done = i <= (currentStreak % 7 || (currentStreak > 0 && currentStreak % 7 === 0 ? 7 : 0));
    const current = (currentStreak % 7 || 7) === i;
    const prefix = done ? '✅' : current ? '▶️' : `  ${i}.`;
    const ksLine = r.ks > 0 ? ` + ${r.ks.toLocaleString()} KS` : '';
    lines.push(`${prefix} ${r.label}: *+${r.coins} MC*${ksLine}`);
  }
  return lines.join('\n');
}

module.exports = {
  doCheckIn,
  getCheckInStatus,
  getMonthCalendar,
  buildCalendar,
  getRewardPreview,
  getDayReward,
  DAILY_REWARD,
  MILESTONES,
  getMSTToday,
  getMSTDate,
  getMSTYesterday,
  isStreakBrokenFor,
  nextRewardFor,
};

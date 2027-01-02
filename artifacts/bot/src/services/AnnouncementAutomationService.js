const crypto = require('crypto');
const AnnouncementSchedule = require('../models/AnnouncementSchedule');
const AnnouncementRun = require('../models/AnnouncementRun');
const AnnouncementDelivery = require('../models/AnnouncementDelivery');
const Product = require('../models/Product');
const Catalog = require('../models/Catalog');
const AccountProduct = require('../models/AccountProduct');
const BroadcastService = require('./BroadcastService');

const MMT_TIME_ZONE = 'Asia/Yangon';
const CLAIM_STALE_MS = 15 * 60 * 1000;

function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: MMT_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date).reduce((out, p) => ({ ...out, [p.type]: p.value }), {});
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute),
  };
}

/**
 * Resolve a one-time schedule's runAt (Asia/Yangon): the persisted runAt
 * when present, otherwise the next occurrence of localHour:localMinute
 * Yangon time strictly after `from`. Returns null when neither is set.
 */
function computeOnceRunAt(schedule, from = new Date()) {
  if (schedule.runAt) {
    const runAt = new Date(schedule.runAt);
    if (!Number.isNaN(runAt.getTime())) return runAt;
  }
  if (schedule.localHour == null) return null;
  const local = localParts(from);
  const offsetMs = 6.5 * 60 * 60_000;
  const candidate = new Date(Date.UTC(
    local.year, local.month - 1, local.day,
    Number(schedule.localHour), Number(schedule.localMinute || 0),
  ));
  if (candidate.getTime() <= from.getTime() + offsetMs) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return new Date(candidate.getTime() - offsetMs);
}

function nextRunAt(schedule, from = new Date()) {
  if (schedule.frequency === 'once') return computeOnceRunAt(schedule, from);
  const local = localParts(from);
  const offsetMs = 6.5 * 60 * 60_000;
  if (schedule.frequency === 'daily' || schedule.frequency === 'weekly' || schedule.frequency === 'monthly') {
    const candidate = new Date(Date.UTC(local.year, local.month - 1, local.day, Number(schedule.localHour ?? 9), Number(schedule.localMinute || 0)));
    const maxDays = schedule.frequency === 'monthly' ? 370 : 8;
    for (let days = 0; days <= maxDays; days += 1) {
      const weekday = candidate.getUTCDay();
      const weekdayOk = schedule.frequency !== 'weekly'
        || !Array.isArray(schedule.weekdays) || !schedule.weekdays.length || schedule.weekdays.includes(weekday);
      const monthDayOk = schedule.frequency !== 'monthly'
        || candidate.getUTCDate() === Number(schedule.monthDay || 1);
      // Compare against the supplied reference time in the same local-clock
      // representation. Using Date.now() here made recovery/tests calculate a
      // past run as nextRunAt when `from` was not the current wall clock.
      if (weekdayOk && monthDayOk && candidate.getTime() > from.getTime() + offsetMs) return new Date(candidate.getTime() - offsetMs);
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
  }
  const minuteStep = schedule.frequency === 'hourly' ? 60
    : schedule.frequency === 'every_6_hours' ? 360
      : Math.max(60, schedule.intervalMinutes || 60);
  return new Date(from.getTime() + minuteStep * 60_000);
}

async function getRotationCategories() {
  const [mainCatalogs, legacyNames] = await Promise.all([
    Catalog.find({ isActive: true, $or: [{ parentCategory: null }, { parentCategory: { $exists: false } }] })
      .select('name').sort({ sortOrder: 1, name: 1 }).lean(),
    Product.distinct('category', { isActive: true, catalogId: null }),
  ]);
  return [...new Set([
    ...mainCatalogs.map((c) => String(c.name || '').trim()).filter(Boolean),
    ...legacyNames.map((name) => String(name || '').trim()).filter(Boolean),
  ])];
}

async function resolveTargets(schedule) {
  if (schedule.targetType === 'product') return Product.find({ _id: { $in: schedule.productIds || [] }, isActive: true });
  if (schedule.targetType === 'account') return AccountProduct.find({ _id: { $in: schedule.accountProductIds || [] }, isActive: true });
  if (schedule.targetType === 'category') {
    const requested = (Array.isArray(schedule.categories) && schedule.categories.length)
      ? schedule.categories.filter(Boolean)
      : [schedule.category].filter(Boolean);
    const catalogs = await Catalog.find({ isActive: true, name: { $in: requested } }).select('_id name').lean();
    const catalogIds = new Set(catalogs.map((c) => String(c._id)));
    const catalogNames = new Set(requested);
    let frontier = [...catalogIds];
    while (frontier.length) {
      const children = await Catalog.find({ isActive: true, parentCategory: { $in: frontier } }).select('_id name').lean();
      frontier = [];
      for (const child of children) {
        const id = String(child._id);
        if (!catalogIds.has(id)) {
          catalogIds.add(id);
          catalogNames.add(child.name);
          frontier.push(id);
        }
      }
    }
    return Product.find({
      isActive: true,
      $or: [
        { catalogId: { $in: [...catalogIds] } },
        { category: { $in: [...catalogNames] } },
      ],
    }).sort({ updatedAt: -1 });
  }
  const [products, accounts] = await Promise.all([
    Product.find({ isActive: true }).sort({ updatedAt: -1 }),
    AccountProduct.find({ isActive: true }).sort({ displayOrder: 1, serviceName: 1 }),
  ]);
  return [...products, ...accounts];
}

function targetType(doc) {
  return doc.serviceName != null ? 'account' : 'shop';
}

function fingerprint(schedule, targets) {
  const snapshot = targets.map((doc) => ({
    type: targetType(doc), id: String(doc._id), price: doc.finalPrice ?? doc.price,
    stock: doc.stockCount ?? null, updatedAt: doc.updatedAt,
  }));
  return crypto.createHash('sha256').update(JSON.stringify({ schedule: String(schedule._id), style: schedule.style, snapshot })).digest('hex');
}

async function claimSchedule(schedule) {
  const token = crypto.randomUUID();
  const staleAt = new Date(Date.now() - CLAIM_STALE_MS);
  const now = new Date();
  const claimed = await AnnouncementSchedule.findOneAndUpdate(
    {
      _id: schedule._id,
      isActive: true,
      $or: [
        { nextRunAt: { $lte: now, $ne: null } },
        { nextRunAt: null, frequency: { $ne: 'once' } },
        { nextRunAt: { $exists: false }, frequency: { $ne: 'once' } },
      ],
      $and: [{ $or: [{ claimedAt: null }, { claimedAt: { $lt: staleAt } }] }],
    },
    { $set: { claimedAt: new Date(), claimToken: token } },
    { new: true }
  );
  return claimed ? { schedule: claimed, token } : null;
}

async function releaseSchedule(id, token, patch = {}) {
  await AnnouncementSchedule.updateOne({ _id: id, claimToken: token }, { $set: patch, $unset: { claimedAt: 1, claimToken: 1 } });
}

async function runSchedule(schedule, token, telegram) {
  // Heartbeat: renew the claim lease while a long broadcast runs so the
  // 15s recovery poll / 10-min cron / another instance cannot re-claim the
  // schedule mid-send and duplicate the mass-send. Lease is 15 min; renew
  // every 5 min, only while we still hold the token.
  const heartbeat = setInterval(() => {
    AnnouncementSchedule.updateOne(
      { _id: schedule._id, claimToken: token },
      { $set: { claimedAt: new Date() } }
    ).catch(() => {});
  }, 5 * 60 * 1000);
  if (heartbeat.unref) heartbeat.unref();
  try {
    return await runScheduleInner(schedule, token, telegram);
  } finally {
    clearInterval(heartbeat);
  }
}

async function runScheduleInner(schedule, token, telegram) {
  let effectiveSchedule = schedule;
  let rotationCategory = null;
  let nextRotationIndex = Number(schedule.rotationIndex || 0);
  if (schedule.targetType === 'all_categories') {
    const categories = await getRotationCategories();
    if (!categories.length) throw new Error('No active categories available for rotation');
    if (schedule.rotationMode === 'random') {
      nextRotationIndex = Math.floor(Math.random() * categories.length);
    } else {
      nextRotationIndex = ((Number(schedule.rotationIndex || 0) % categories.length) + categories.length) % categories.length;
    }
    rotationCategory = categories[nextRotationIndex];
    effectiveSchedule = {
      ...schedule,
      targetType: 'category',
      categories: [rotationCategory],
      category: rotationCategory,
    };
  }
  const targets = await resolveTargets(effectiveSchedule);
  const fp = fingerprint({ ...schedule, rotationCategory }, targets);
  // Fingerprints prevent duplicate one-time announcements only. Recurring
  // schedules must run again even when product data is unchanged.
  if (schedule.frequency === 'once' && schedule.lastFingerprint === fp && schedule.style !== 'restock') {
    await AnnouncementRun.create({ scheduleId: schedule._id, trigger: 'scheduled', fingerprint: fp, status: 'skipped_duplicate', selectedCount: targets.length, completedAt: new Date() });
    const next = schedule.frequency === 'once' ? null : nextRunAt(schedule);
    const rotationPatch = schedule.targetType === 'all_categories' && schedule.rotationMode !== 'random'
      ? { rotationIndex: nextRotationIndex + 1 }
      : {};
    await releaseSchedule(schedule._id, token, { lastRunAt: new Date(), nextRunAt: next, lastFingerprint: fp, ...rotationPatch });
    return { skipped: true, selected: targets.length };
  }

  const run = await AnnouncementRun.create({ scheduleId: schedule._id, trigger: 'scheduled', fingerprint: fp, selectedCount: targets.length });
  let channelSent = 0, userSent = 0, failed = 0, blocked = 0, channelError = null;
  try {
    if (schedule.targetType === 'category' || schedule.targetType === 'all_categories') {
      const result = await BroadcastService.announceProductsEverywhere(targets, schedule.style === 'flash' ? 'flash' : 'new', telegram, {
        scheduleId: schedule._id, runId: run._id, retentionSeconds: schedule.retentionSeconds, destination: schedule.destination,
        compactCategory: schedule.targetType === 'all_categories',
        categoryName: rotationCategory || effectiveSchedule.category || effectiveSchedule.categories?.[0] || null,
      });
      channelSent += result.channelOk ? 1 : 0;
      userSent += result.sent || 0;
      blocked += result.blocked || 0;
      if (result.channelError) channelError = result.channelError;
      // Channel failure only counts when the channel was a destination;
      // users-only schedules have channelOk=false by design.
      failed += result.failed || (schedule.destination !== 'users' && !result.channelOk ? 1 : 0);
    } else for (const target of targets) {
      try {
        if (targetType(target) === 'account') {
          const result = await BroadcastService.announceAccountProductEverywhere(target, telegram, {
            scheduleId: schedule._id, runId: run._id, retentionSeconds: schedule.retentionSeconds, destination: schedule.destination,
          });
          channelSent += result.channelOk ? 1 : 0; userSent += result.sent || 0; failed += result.failed || 0; blocked += result.blocked || 0; if (result.channelError) channelError = result.channelError;
        } else {
          const result = await BroadcastService.announceProductEverywhere(target, schedule.style === 'flash' ? 'flash' : 'new', telegram, {
            scheduleId: schedule._id, runId: run._id, retentionSeconds: schedule.retentionSeconds, destination: schedule.destination,
          });
          channelSent += result.channelOk ? 1 : 0; userSent += result.sent || 0; failed += result.failed || 0; blocked += result.blocked || 0; if (result.channelError) channelError = result.channelError;
        }
      } catch (err) { failed += 1; console.error('[AnnouncementAutomation] target failed:', err.message); }
    }
    if (targets.length && channelSent + userSent === 0 && failed > 0) {
      throw new Error(channelError || 'All announcement sends failed');
    }
    await AnnouncementRun.updateOne({ _id: run._id }, { $set: { status: 'completed', completedAt: new Date(), channelSent, userSent, failed, blocked, ...(channelError ? { error: channelError } : {}) } });
    await AnnouncementSchedule.updateOne(
      { _id: schedule._id, claimToken: token },
      {
        $set: {
          lastRunAt: new Date(),
          nextRunAt: schedule.frequency === 'once' ? null : nextRunAt(schedule),
          lastFingerprint: fp,
          ...(schedule.targetType === 'all_categories' && schedule.rotationMode !== 'random'
            ? { rotationIndex: nextRotationIndex + 1 }
            : {}),
        },
        $inc: { sendCount: userSent, failedCount: failed },
        $unset: { claimedAt: 1, claimToken: 1 },
      }
    );
    return { selected: targets.length, channelSent, userSent, failed, blocked };
  } catch (err) {
    await AnnouncementRun.updateOne({ _id: run._id }, { $set: { status: 'failed', completedAt: new Date(), error: err.message, channelSent, userSent, failed, blocked } });
    const newFailedCount = (schedule.failedCount || 0) + 1;
    // Poison-schedule guard: a one-time schedule that keeps failing is
    // auto-paused after 5 attempts instead of retrying every 5 min forever.
    const exhausted = schedule.frequency === 'once' && newFailedCount >= 5;
    if (exhausted) {
      console.error(`[AnnouncementAutomation] schedule ${schedule._id} auto-paused after ${newFailedCount} failed attempts: ${err.message}`);
    }
    await releaseSchedule(schedule._id, token, {
      failedCount: newFailedCount,
      nextRunAt: exhausted ? null : retryRunAt(schedule, newFailedCount),
      ...(exhausted ? { isActive: false } : {}),
    });
    throw err;
  }
}

function retryRunAt(schedule, failedCount = 1, from = new Date()) {
  // A failed run must release its lease and become eligible again. Use a
  // bounded exponential backoff instead of leaving a claimed schedule stuck
  // until the stale-claim timeout (or retrying a one-time schedule in a tight
  // loop because its original runAt is already in the past).
  const attempt = Math.max(1, Number(failedCount) || 1);
  const delayMinutes = schedule.frequency === 'once'
    ? 5
    : Math.min(60, 2 ** Math.min(attempt - 1, 6));
  return new Date(from.getTime() + delayMinutes * 60_000);
}

async function runDueSchedules(telegram) {
  // Backfill one-time schedules persisted without runAt/nextRunAt (the
  // /annschedule add path used to drop runAt, so they could never run):
  // persist the resolved Yangon runAt and arm nextRunAt. Completed once
  // schedules have lastRunAt set and are never re-armed.
  try {
    const unarmed = await AnnouncementSchedule.find({
      isActive: true,
      frequency: 'once',
      nextRunAt: null,
      lastRunAt: null,
    }).limit(50).lean();
    for (const s of unarmed) {
      const runAt = computeOnceRunAt(s);
      if (!runAt) continue;
      await AnnouncementSchedule.updateOne(
        { _id: s._id, frequency: 'once', nextRunAt: null, lastRunAt: null },
        { $set: { runAt, nextRunAt: runAt } },
      );
    }
  } catch (err) {
    console.error('[AnnouncementAutomation] once-schedule backfill failed:', err.message);
  }
  const now = new Date();
  const candidates = await AnnouncementSchedule.find({
    isActive: true,
    $or: [
      { nextRunAt: { $lte: now, $ne: null } },
      { nextRunAt: null, frequency: { $ne: 'once' } },
      { nextRunAt: { $exists: false }, frequency: { $ne: 'once' } },
    ],
  }).sort({ nextRunAt: 1, _id: 1 }).limit(50).lean();

  const summary = { considered: candidates.length, claimed: 0, completed: 0, skipped: 0, failed: 0 };
  for (const candidate of candidates) {
    let claimed;
    try {
      claimed = await claimSchedule(candidate);
    } catch (err) {
      summary.failed += 1;
      console.error('[AnnouncementAutomation] schedule claim failed:', candidate._id, err.message);
      continue;
    }
    if (!claimed) continue;
    summary.claimed += 1;

    try {
      const result = await runSchedule(claimed.schedule, claimed.token, telegram);
      if (result.skipped) summary.skipped += 1;
      else summary.completed += 1;
    } catch (err) {
      summary.failed += 1;
      console.error('[AnnouncementAutomation] schedule failed:', candidate._id, err.message);

      // runSchedule handles failures after a run record is created. Errors
      // while resolving categories/products or creating that record happen
      // earlier, so release the lease here as a final safety net. The token
      // condition makes this a no-op if runSchedule already released it.
      const failedCount = Number(claimed.schedule.failedCount || 0) + 1;
      await AnnouncementSchedule.updateOne(
        { _id: claimed.schedule._id, claimToken: claimed.token },
        {
          $set: { nextRunAt: retryRunAt(claimed.schedule, failedCount) },
          $inc: { failedCount: 1 },
          $unset: { claimedAt: 1, claimToken: 1 },
        }
      ).catch((releaseError) => {
        console.error('[AnnouncementAutomation] failed to release schedule claim:', candidate._id, releaseError.message);
      });
    }
  }
  return summary;
}

/**
 * Manual Run Now for ONE schedule: claims only that schedule (even if paused
 * or not yet due) without touching isActive/nextRunAt phase — the original
 * schedule state is restored afterwards. Never runs other due schedules.
 */
async function runScheduleById(id, telegram) {
  const token = crypto.randomUUID();
  const staleAt = new Date(Date.now() - CLAIM_STALE_MS);
  const claimed = await AnnouncementSchedule.findOneAndUpdate(
    { _id: id, $or: [{ claimedAt: null }, { claimedAt: { $lt: staleAt } }] },
    { $set: { claimedAt: new Date(), claimToken: token } },
    { new: true },
  );
  if (!claimed) return { completed: 0, failed: 0, skipped: 1, reason: 'already_running_or_missing' };
  const original = { isActive: claimed.isActive, nextRunAt: claimed.nextRunAt };
  let outcome = 'failed';
  try {
    const result = await runSchedule(claimed, token, telegram);
    outcome = result.skipped ? 'skipped' : 'completed';
    return { completed: result.skipped ? 0 : 1, failed: 0, skipped: result.skipped ? 1 : 0, ...result };
  } catch (err) {
    return { completed: 0, failed: 1, skipped: 0, error: err.message };
  } finally {
    // Preserve the schedule phase ONLY for a successful/skipped manual run
    // of a recurring schedule whose next run is still in the future.
    // Never undo a one-time completion (nextRunAt=null), an auto-pause
    // after exhausted failures (isActive=false), or a failure backoff —
    // restoring those re-armed the schedule and duplicated the send.
    const preservePhase = claimed.frequency !== 'once'
      && outcome !== 'failed'
      && original.nextRunAt
      && new Date(original.nextRunAt).getTime() > Date.now();
    if (preservePhase) {
      await AnnouncementSchedule.updateOne(
        { _id: id, claimToken: { $ne: token }, isActive: original.isActive },
        { $set: original },
      ).catch(() => {});
    }
  }
}

async function cleanupDeliveries(telegram) {
  const now = new Date();
  // Only user messages are auto-deleted by schedule retention. Channel posts
  // are intentionally preserved, matching the admin setting semantics.
  const due = await AnnouncementDelivery.find({
    destination: 'user',
    status: { $in: ['sent', 'failed'] },
    deleteAt: { $ne: null, $lte: now },
  }).sort({ deleteAt: 1 }).limit(500);
  let deleted = 0, alreadyGone = 0, failed = 0;
  for (const delivery of due) {
    try {
      await telegram.deleteMessage(delivery.chatId, delivery.messageId);
      await AnnouncementDelivery.updateOne(
        { _id: delivery._id },
        { $set: { status: 'deleted', lastError: null }, $inc: { attempts: 1 } }
      );
      deleted += 1;
    } catch (err) {
      const code = err.response?.error_code ?? err.code;
      const description = String(err.response?.description || err.message || '').toLowerCase();
      // Telegram returns 400 when a user already deleted the message or when
      // it is no longer available. Treat that as successful cleanup.
      if (code === 400 && /message to delete not found|message can't be deleted|message not found|chat not found/.test(description)) {
        await AnnouncementDelivery.updateOne(
          { _id: delivery._id },
          { $set: { status: 'deleted', lastError: null }, $inc: { attempts: 1 } }
        );
        alreadyGone += 1;
      } else {
        failed += 1;
        await AnnouncementDelivery.updateOne(
          { _id: delivery._id },
          { $set: { status: 'failed', lastError: String(err.message || err) }, $inc: { attempts: 1 } }
        );
      }
    }
  }
  if (due.length || failed) {
    console.log(`[AnnouncementAutomation] cleanup due=${due.length} deleted=${deleted} alreadyGone=${alreadyGone} failed=${failed}`);
  }
  return { considered: due.length, deleted: deleted + alreadyGone, failed };
}

module.exports = { localParts, nextRunAt, computeOnceRunAt, retryRunAt, resolveTargets, runDueSchedules, runScheduleById, cleanupDeliveries, getRotationCategories, claimSchedule };

/**
 * RefCampaignService — counts completed referrals toward the active campaign
 * and auto-grants rewards, respecting per-user and campaign-wide limits.
 *
 * Concurrency-safe: all counter updates use conditional findOneAndUpdate + $inc
 * so parallel top-up approvals can never double-pay or overshoot quotas.
 */
const RefCampaign = require('../models/RefCampaign');
const RefCampaignEntry = require('../models/RefCampaignEntry');
const { creditCoin, creditKS } = require('./WalletService');
const { generateCoupon } = require('./PromoService');
const { auditLog } = require('./logger');
const { estimateAccountAgeDays } = require('../utils/accountAge');
const { config } = require('../../config/settings');

function rewardText(c) {
  if (c.rewardType === 'mc') return `${c.rewardAmount} MC`;
  if (c.rewardType === 'ks') return `${c.rewardAmount.toLocaleString()} KS`;
  if (c.rewardType === 'product_free') return `🎁 ${c.rewardLabel || 'Product'} (အခမဲ့)`;
  if (c.rewardType === 'product_price') return `🎁 ${c.rewardLabel || 'Product'} (${Number(c.campaignPrice || 0).toLocaleString()} KS)`;
  return c.rewardLabel || 'Product';
}

// Ensure the referrer's campaign entry exists AND carries this referee as a
// participant (pending). Used at registration time and as a backfill at
// completion time — a referral registered before the campaign started (or
// whose pending registration was missed) must still be countable, and the
// pending->qualified transition in the counting update is the duplicate
// guard, so the participant row has to exist before counting.
async function ensureParticipant(camp, referrer, referee) {
  const entryFilter = { campaignId: camp._id, telegramId: referrer.telegramId };
  const participantMissing = {
    ...entryFilter,
    participants: { $not: { $elemMatch: { refereeId: referee._id } } },
  };
  const participant = {
    refereeId: referee._id, telegramId: referee.telegramId, status: 'pending', joinedAt: new Date(),
  };
  try {
    await RefCampaignEntry.updateOne(
      participantMissing,
      {
        $setOnInsert: { userId: referrer._id, countedRefs: 0, totalRefs: 0, rewardsClaimed: 0 },
        $push: { participants: participant },
      },
      { upsert: true }
    );
  } catch (err) {
    // A concurrent registration may create the unique campaign/user entry
    // first. Retry without upsert; never duplicate the referee.
    if (err?.code !== 11000) throw err;
    await RefCampaignEntry.updateOne(participantMissing, {
      $push: { participants: participant },
    });
  }
}

async function registerPendingReferralForCampaigns(referrer, referee) {
  if (!referrer || !referee) return;
  const campaigns = await RefCampaign.getActiveMany();
  for (const camp of campaigns) {
    await ensureParticipant(camp, referrer, referee);
  }
}

function myanmarDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Rangoon' }).format(date);
}

/**
 * Called when a referral is completed for the first time (referee's first
 * qualifying top-up). Increments progress and grants rewards when due.
 */
async function onReferralCompletedForCampaign(referrer, telegram, referee = null, topupAmount = 0, campaignOverride = null) {
  try {
    const camp = campaignOverride || await RefCampaign.getActive();
    if (!camp) return null;
    const participantFilter = referee ? { campaignId: camp._id, telegramId: referrer.telegramId, 'participants.refereeId': referee._id } : null;

    // Backfill entry + pending participant if registration missed it (e.g.
    // referral predates the campaign), so reject/qualified transitions and
    // the counting guard below always have a participant row to act on.
    if (referee) await ensureParticipant(camp, referrer, referee);

    // Anti-gaming: invited user's first top-up must meet the campaign minimum
    if (camp.minRefereeTopup > 0 && topupAmount < camp.minRefereeTopup) {
      try {
        if (telegram) {
          await telegram.sendMessage(
            referrer.telegramId,
            `🎯 Campaign "${camp.title}"\n\n⚠️ ဒီ ref ကို campaign မှာ မတွက်ပေးနိုင်ပါ — ဖိတ်ခံရသူက အနည်းဆုံး ${camp.minRefereeTopup.toLocaleString()} KS ငွေဖြည့်ရပါမယ် (ဒီတစ်ကြိမ် ${topupAmount.toLocaleString()} KS ပဲ ဖြည့်ထားလို့ပါ)။\n\n_ပုံမှန် referral commission ကတော့ ရရှိပြီးသားပါ။_`
          );
        }
      } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
      await auditLog(referrer.telegramId, 'REF_CAMPAIGN_TOPUP_REJECT', camp._id.toString(), 'System', {
        refereeId: referee ? referee.telegramId : null, topupAmount, minRequired: camp.minRefereeTopup,
      });
      if (participantFilter) {
        await RefCampaignEntry.updateOne(
          { campaignId: camp._id, telegramId: referrer.telegramId, participants: { $elemMatch: { refereeId: referee._id, status: 'pending' } } },
          { $set: { 'participants.$.status': 'rejected', 'participants.$.topupAmount': topupAmount, 'participants.$.reason': `topup_min_${camp.minRefereeTopup}` } }
        );
      }
      return null;
    }

    // Anti-fraud: invited user's estimated Telegram account age must meet minimum
    if (camp.minRefereeAgeDays > 0 && referee) {
      const ageDays = estimateAccountAgeDays(referee.telegramId);
      if (ageDays < camp.minRefereeAgeDays) {
        try {
          if (telegram) {
            await telegram.sendMessage(
              referrer.telegramId,
              `🎯 Campaign "${camp.title}"\n\n⚠️ ဒီ ref ကို campaign မှာ မတွက်ပေးနိုင်ပါ — ဖိတ်ခံရသူရဲ့ Telegram account သက်တမ်းက အနည်းဆုံး ${camp.minRefereeAgeDays} ရက် ရှိရပါမယ် (ခန့်မှန်း ${ageDays} ရက်ပဲ ရှိသေးလို့ပါ)။\n\n_ပုံမှန် referral commission ကတော့ ရရှိပြီးသားပါ။_`
            );
          }
        } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
        await auditLog(referrer.telegramId, 'REF_CAMPAIGN_AGE_REJECT', camp._id.toString(), 'System', {
          refereeId: referee.telegramId, estAgeDays: ageDays, minRequired: camp.minRefereeAgeDays,
        });
        if (participantFilter) {
          await RefCampaignEntry.updateOne(
            { campaignId: camp._id, telegramId: referrer.telegramId, participants: { $elemMatch: { refereeId: referee._id, status: 'pending' } } },
            { $set: { 'participants.$.status': 'rejected', 'participants.$.topupAmount': topupAmount, 'participants.$.reason': `account_age_${camp.minRefereeAgeDays}` } }
          );
        }
        return null;
      }
    }

    // NOTE: the participant is NOT marked qualified here. Qualification
    // happens inside the atomic counting update below, in the same write
    // that checks the invite caps — previously a cap-rejected referral was
    // already burned as 'qualified' without ever being counted.

    // Ensure entry exists (idempotent upsert; no-op when referee backfill ran)
    await RefCampaignEntry.updateOne(
      { campaignId: camp._id, telegramId: referrer.telegramId },
      { $setOnInsert: { userId: referrer._id, countedRefs: 0, totalRefs: 0, rewardsClaimed: 0 } },
      { upsert: true }
    );

    // Atomically count this referral, respecting lifetime and Myanmar-day caps.
    const entryId = { campaignId: camp._id, telegramId: referrer.telegramId };
    const dayKey = myanmarDateKey();
    if (camp.maxDailyInvites > 0) {
      await RefCampaignEntry.updateOne(
        { ...entryId, dailyInviteDate: { $ne: dayKey } },
        { $set: { dailyInviteDate: dayKey, dailyInviteCount: 0 } },
      );
    }
    const countFilter = { ...entryId };
    if (camp.maxInvitesPerUser > 0) countFilter.totalRefs = { $lt: camp.maxInvitesPerUser };
    if (camp.maxDailyInvites > 0) {
      countFilter.$or = [
        { dailyInviteDate: dayKey, dailyInviteCount: { $lt: camp.maxDailyInvites } },
        { dailyInviteDate: { $ne: dayKey } },
      ];
    }
    // Duplicate guard + qualification in the SAME atomic update as the cap
    // check and counter increment: only a still-pending participant can be
    // counted, and they become qualified exactly when counted. A cap
    // rejection leaves them pending instead of falsely qualified.
    if (referee) {
      countFilter.participants = { $elemMatch: { refereeId: referee._id, status: 'pending' } };
    }
    let entry = await RefCampaignEntry.findOneAndUpdate(
      countFilter,
      {
        $inc: { totalRefs: 1, countedRefs: 1, dailyInviteCount: camp.maxDailyInvites > 0 ? 1 : 0 },
        $set: {
          dailyInviteDate: dayKey,
          ...(referee ? {
            'participants.$.status': 'qualified',
            'participants.$.topupAmount': topupAmount,
            'participants.$.reason': null,
          } : {}),
        },
      },
      { new: true }
    );
    if (!entry) return null; // invite cap reached, or already qualified/rejected — not counted

    const granted = [];
    const coupons = []; // product_free reward coupon codes issued this round

    // Grant as many rewards as earned (usually 0 or 1)
    // Each iteration: (1) atomically reserve from user's counters,
    // (2) atomically reserve a campaign-wide quota slot, (3) deliver.
    for (;;) {
      // (1) Reserve from user's progress
      const entryFilter = { _id: entry._id, countedRefs: { $gte: camp.requiredRefs } };
      if (camp.maxRewardsPerUser > 0) entryFilter.rewardsClaimed = { $lt: camp.maxRewardsPerUser };
      const updatedEntry = await RefCampaignEntry.findOneAndUpdate(
        entryFilter,
        { $inc: { countedRefs: -camp.requiredRefs, rewardsClaimed: 1 } },
        { new: true }
      );
      if (!updatedEntry) break;
      entry = updatedEntry;

      // (2) Reserve a campaign-wide quota slot (and require still active)
      const campFilter = { _id: camp._id, isActive: true };
      if (camp.totalRewardLimit > 0) {
        campFilter.totalRewardsClaimed = { $lt: camp.totalRewardLimit };
      }
      const updatedCamp = await RefCampaign.findOneAndUpdate(
        campFilter,
        { $inc: { totalRewardsClaimed: 1 } },
        { new: true }
      );
      if (!updatedCamp) {
        // Quota full or campaign ended meanwhile — roll back user reservation
        await RefCampaignEntry.updateOne(
          { _id: entry._id },
          { $inc: { countedRefs: camp.requiredRefs, rewardsClaimed: -1 } }
        );
        entry = await RefCampaignEntry.findById(entry._id);
        break;
      }

      // (3) Deliver reward. Deterministic txId keyed by the reserved
      // rewardsClaimed value: if delivery throws after the wallet actually
      // credited and the reservations roll back, the retry re-reserves the
      // same rewardsClaimed and WalletService dedupes on this txId instead
      // of paying twice.
      const rewardTxId = `refcampaign:${camp._id}:${entry._id}:${entry.rewardsClaimed}`;
      try {
        if (camp.rewardType === 'mc') {
          await creditCoin(referrer._id, camp.rewardAmount, {
            type: 'Bonus', txId: rewardTxId, note: `Ref campaign reward: ${camp.title}`,
          });
        } else if (camp.rewardType === 'ks') {
          await creditKS(referrer._id, camp.rewardAmount, {
            type: 'Bonus', txId: rewardTxId, note: `Ref campaign reward: ${camp.title}`,
          });
        } else if (camp.rewardType === 'product_free' || camp.rewardType === 'product_price') {
          // Product reward — issue a personal coupon for the selected bot product.
          // product_free uses 100% off; product_price uses a flat discount so
          // the winner pays the configured campaign price.

          // product so the winner can buy it once for free in the shop.
          // Only mint if the product still exists AND is active, otherwise the
          // coupon would be un-redeemable (orderScene/OrderService reject
          // missing/inactive products) — fall back to manual admin delivery.
          const Product = require('../models/Product');
          const prod = camp.rewardProductId ? await Product.findById(camp.rewardProductId) : null;
          if (prod && prod.isActive) {
            const promo = await generateCoupon(config.bot.adminId, {
              discountType: camp.rewardType === 'product_free' ? 'Percentage' : 'Flat',
              value: camp.rewardType === 'product_free'
                ? 100
                : Math.max(0, Number(prod.finalPrice || 0) - Number(camp.campaignPrice || 0)),
              maxUses: null,
              perUserLimit: 1,
              scopeType: 'product',
              scopeProducts: [prod._id],
              restrictedToUserId: referrer._id,
              source: 'reward',
              description: `Ref campaign free product: ${camp.title}`,
              prefix: 'REF',
            });
            coupons.push(promo.code);
          } else {
            // linked product deleted/inactive — alert admin for manual remedy
            try {
              await telegram.sendMessage(
                config.bot.adminId,
                `🎯 Campaign ဆု ပေးရန်! (⚠️ ဆု product မရှိတော့/ပိတ်ထား — coupon မထုတ်နိုင်)\n\nCampaign: ${camp.title}\nUser: ${referrer.username ? '@' + referrer.username : referrer.telegramId} (ID: ${referrer.telegramId})\nဆု: ${camp.rewardLabel}\n\n→ လက်ဖြင့် ပို့ပေးပါ။`
              );
            } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
          }
        } else {
          // product — manual delivery: alert admin
          try {
            await telegram.sendMessage(
              config.bot.adminId,
              `🎯 Campaign ဆု ပေးရန်!\n\nCampaign: ${camp.title}\nUser: ${referrer.username ? '@' + referrer.username : referrer.telegramId} (ID: ${referrer.telegramId})\nဆု: ${camp.rewardLabel}\n\n→ လက်ဖြင့် ပို့ပေးပါ။`
            );
          } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
        }
      } catch (deliverErr) {
        // Wallet credit failed — roll back both reservations, alert admin
        console.error('[RefCampaign] ❌ Reward delivery failed:', deliverErr.message);
        await RefCampaignEntry.updateOne(
          { _id: entry._id },
          { $inc: { countedRefs: camp.requiredRefs, rewardsClaimed: -1 } }
        );
        await RefCampaign.updateOne({ _id: camp._id }, { $inc: { totalRewardsClaimed: -1 } });
        try {
          await telegram.sendMessage(
            config.bot.adminId,
            `⚠️ Campaign ဆုပေးရာမှာ error တက်လို့ ပြန်ရုပ်သိမ်းလိုက်ပါတယ်။\nUser: ${referrer.telegramId}\nError: ${deliverErr.message}`
          );
        } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
        break;
      }

      granted.push(rewardText(camp));
      await auditLog(referrer.telegramId, 'REF_CAMPAIGN_REWARD', camp._id.toString(), 'System', { reward: rewardText(camp) });

      // Quota full → atomically end campaign (only one caller wins)
      if (updatedCamp.totalRewardLimit > 0 && updatedCamp.totalRewardsClaimed >= updatedCamp.totalRewardLimit) {
        const ended = await RefCampaign.findOneAndUpdate(
          { _id: camp._id, isActive: true },
          { $set: { isActive: false, endedAt: new Date(), endReason: 'quota_full' } },
          { new: true }
        );
        if (ended) {
          try {
            await telegram.sendMessage(
              config.bot.adminId,
              `🏁 Campaign "${camp.title}" — ဆု ${updatedCamp.totalRewardLimit} ခု ပြည့်သွားလို့ အလိုအလျောက် ပိတ်လိုက်ပါပြီ။`
            );
          } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
        }
        break;
      }
    }

    await notifyUser(telegram, referrer, camp, entry, granted, coupons);
    return { granted };
  } catch (err) {
    console.error('[RefCampaign] ❌ onReferralCompleted:', err.message);
    return null;
  }
}

async function notifyUser(telegram, referrer, camp, entry, granted, coupons = []) {
  if (!telegram) return;
  try {
    if (granted.length) {
      let tail;
      if (camp.rewardType === 'product_free' || camp.rewardType === 'product_price') {
        tail = coupons.length
          ? `\n\n🎟 သင့် coupon code: ${coupons.join(', ')}\n\n` +
            `👉 Shop ထဲဝင် → "${camp.rewardLabel}" ကို ရွေး → coupon သုံးပြီး ${camp.rewardType === 'product_free' ? 'အခမဲ့' : `${Number(camp.campaignPrice || 0).toLocaleString()} KS နဲ့`} ဝယ်လိုက်ပါ!\n` +
            `(order လုပ်တဲ့အခါ ဒီ coupon က button အဖြစ် အလိုအလျောက် ပေါ်ပါလိမ့်မယ်။)`
          : `\n\nAdmin က မကြာခင် ဆက်သွယ်ပြီး ပို့ပေးပါမယ်။`;
      } else if (camp.rewardType === 'product') {
        tail = `\n\nAdmin က မကြာခင် ဆက်သွယ်ပြီး ပို့ပေးပါမယ်။`;
      } else {
        tail = `\n\nWallet ထဲ ထည့်ပြီးပါပြီ။`;
      }
      await telegram.sendMessage(
        referrer.telegramId,
        `🎁 Campaign ဆု ရပါပြီ!\n\n🎯 ${camp.title}\n🏆 ဆု: ${granted.join(', ')}${tail}`
      );
    } else {
      const remain = Math.max(0, camp.requiredRefs - (entry?.countedRefs || 0));
      await telegram.sendMessage(
        referrer.telegramId,
        `🎯 Campaign တိုးတက်မှု!\n\n"${camp.title}"\n📊 ${entry?.countedRefs || 0}/${camp.requiredRefs} — နောက် ${remain} ယောက်ပဲ လိုပါတော့တယ်!\n🏆 ဆု: ${rewardText(camp)}`
      );
    }
  } catch (err) { console.warn('[RefCampaignService] ignored error:', err.message); }
}

async function onReferralCompleted(referrer, telegram, referee = null, topupAmount = 0) {
  const campaigns = typeof RefCampaign.getActiveMany === 'function'
    ? await RefCampaign.getActiveMany()
    : [await RefCampaign.getActive()].filter(Boolean);
  if (!campaigns.length) return null;
  if (campaigns.length === 1) {
    return onReferralCompletedForCampaign(referrer, telegram, referee, topupAmount, campaigns[0]);
  }
  const results = [];
  for (const campaign of campaigns) {
    const result = await onReferralCompletedForCampaign(referrer, telegram, referee, topupAmount, campaign);
    if (result) results.push({ campaignId: campaign._id, ...result });
  }
  return results.length ? { campaigns: results } : null;
}

module.exports = { onReferralCompleted, rewardText, registerPendingReferralForCampaigns };

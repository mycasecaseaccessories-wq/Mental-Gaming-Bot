/**
 * My Orders — Full order history
 *
 * /orders       — paginated list (8 per page) with status filter
 * order_detail  — rich detail: price breakdown, delivered code, reorder
 * order_reorder — one-tap reorder from a previous order
 */

const { Markup } = require('telegraf');
const Nav = require('../services/NavigationService');
const { getTheme } = require('../services/ThemeService');
const { buildMessage, price, statusBadge, formatDate, truncate } = require('../utils/ui');
const Order = require('../models/Order');

const PAGE_SIZE = 8;

// ── Ownership-scoped order lookup ─────────────────────────────────────────────
// Inline buttons stay live when forwarded, so every order action must verify
// the order belongs to the tapper before showing delivered codes or acting.
async function findOwnOrder(ctx, orderId, populateProduct = false) {
  const User = require('../models/User');
  const user = ctx.user?._id ? ctx.user : await User.findByTelegramId(ctx.from.id);
  if (!user) return null;
  let query = Order.findOne({ _id: orderId, userId: user._id });
  if (populateProduct) query = query.populate('productId');
  return query;
}

// ── Status filter icon map ─────────────────────────────────────────────────────
const STATUS_ICON = {
  Pending:    '🟡',
  Processing: '🔵',
  Success:    '🟢',
  Cancelled:  '🔴',
  Refunded:   '🔵',
};

// ── Build orders list text + keyboard ─────────────────────────────────────────
async function buildOrdersPage(telegramId, page = 1, filter = 'all') {
  const User = require('../models/User');
  const user = await User.findByTelegramId(telegramId);
  if (!user) return null;

  const query = { userId: user._id };
  if (filter !== 'all') {
    const filterMap = { pending: 'Pending', completed: 'Success', cancelled: 'Cancelled' };
    if (filterMap[filter]) query.status = filterMap[filter];
  }

  const total   = await Order.countDocuments(query);
  const orders  = await Order.find(query)
    .populate('productId', 'name productType')
    .sort({ timestamp: -1 })
    .skip((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const counts = await Order.aggregate([
    { $match: { userId: user._id } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const cMap = Object.fromEntries(counts.map((c) => [c._id, c.count]));

  return { orders, total, page, totalPages, filter, cMap };
}

// ── Keyboard helpers ──────────────────────────────────────────────────────────
function ordersKeyboard(page, totalPages, filter, orderRows) {
  const filterBtns = [
    Markup.button.callback(filter === 'all'       ? '● All'       : '○ All',       `orders_list:1:all`),
    Markup.button.callback(filter === 'pending'   ? '● Pending'   : '○ Pending',   `orders_list:1:pending`),
    Markup.button.callback(filter === 'completed' ? '● Done'      : '○ Done',      `orders_list:1:completed`),
  ];

  const navBtns = [];
  if (page > 1)          navBtns.push(Markup.button.callback('◀ Prev', `orders_list:${page - 1}:${filter}`));
  if (page < totalPages) navBtns.push(Markup.button.callback('Next ▶', `orders_list:${page + 1}:${filter}`));

  const rows = [
    filterBtns,
    ...orderRows,
  ];
  if (navBtns.length) rows.push(navBtns);
  rows.push(Nav.homeButton('🏠 Main Menu'));

  return Markup.inlineKeyboard(rows);
}

// ── Nav view (entry point) ────────────────────────────────────────────────────
Nav.register({
  id: 'my_orders',
  title: '📦 My Orders',
  build: async (ctx, theme) => {
    const data = await buildOrdersPage(ctx.from.id, 1, 'all');
    if (!data) return { text: '❌ အော်ဒါများ မဆွဲတင်နိုင်ပါ။ /start နှိပ်ပြီး ပြန်စမ်းပါ။', keyboard: Markup.inlineKeyboard([Nav.homeButton()]) };

    if (!data.orders.length) {
      return {
        text: buildMessage(theme, [{
          title: '📦 My Orders',
          lines: [
            `${theme.emoji.bullet} You have no orders yet.`,
            `${theme.emoji.store} Use /shop to browse products.`,
          ],
        }]),
        keyboard: Markup.inlineKeyboard([
          [Markup.button.callback('🛒 Go to Shop', 'nav:go:shop')],
          Nav.homeButton('🏠 Main Menu'),
        ]),
      };
    }

    const { orders, total, totalPages, cMap } = data;
    const orderRows = orders.map((o) => [
      Markup.button.callback(
        `${STATUS_ICON[o.status] || '⚪'} ${truncate(o.productId?.name || 'Order', 22)} — ${price(o.amount)}`,
        `order_detail:${o._id}`
      ),
    ]);

    const text = buildMessage(theme, [{
      title: '📦 My Orders',
      lines: [
        `${theme.emoji.bullet} Total: ${theme.format.bold(String(total))}`,
        `🟡 Pending: ${cMap['Pending'] || 0}  🟢 Done: ${cMap['Success'] || 0}  🔴 Cancelled: ${cMap['Cancelled'] || 0}`,
        ``,
        `_Tap an order to view details:_`,
      ],
    }]);

    return {
      text,
      keyboard: ordersKeyboard(1, totalPages, 'all', orderRows),
    };
  },
});

module.exports = function registerOrders(bot) {

  bot.command('orders', async (ctx) => {
    await Nav.navigate(ctx, 'my_orders');
  });

  bot.hears(['📦 My Orders', '📦 အော်ဒါများ'], async (ctx) => {
    await Nav.navigate(ctx, 'my_orders');
  });

  // ── Entry point from product page ─────────────────────────────────────────
  bot.action(/^order_start:(.+)$/, async (ctx) => {
    const productId = ctx.match[1];
    if (!/^[a-f0-9]{24}$/i.test(productId)) {
      return ctx.answerCbQuery('❌ Invalid product.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    ctx.session.orderProductId = productId;
    ctx.session.orderProduct = null;
    ctx.session.orderVariantId = null;
    ctx.session.orderVariantProductId = null;
    await ctx.scene.enter('order_scene');
  });

  // ── Paginated orders list ─────────────────────────────────────────────────
  bot.action(/^orders_list:(\d+):(all|pending|completed|cancelled)$/, async (ctx) => {
    const page   = Math.max(1, Math.min(parseInt(ctx.match[1], 10) || 1, 10000));
    const filter = ctx.match[2];
    const theme  = getTheme(ctx.user);

    const data = await buildOrdersPage(ctx.from.id, page, filter);
    if (!data || !data.orders.length) {
      return ctx.answerCbQuery('ဒီ filter မှာ အော်ဒါ မရှိပါ။', { show_alert: true });
    }
    await ctx.answerCbQuery();

    const { orders, total, totalPages, cMap } = data;
    const orderRows = orders.map((o) => [
      Markup.button.callback(
        `${STATUS_ICON[o.status] || '⚪'} ${truncate(o.productId?.name || 'Order', 22)} — ${price(o.amount)}`,
        `order_detail:${o._id}`
      ),
    ]);

    const filterLabel = { all: 'All', pending: 'Pending', completed: 'Completed' }[filter] || 'All';
    const text = buildMessage(theme, [{
      title: `📦 My Orders — ${filterLabel}`,
      lines: [
        `${theme.emoji.bullet} Total: ${theme.format.bold(String(total))}`,
        `🟡 Pending: ${cMap['Pending'] || 0}  🟢 Done: ${cMap['Success'] || 0}  🔴 Cancelled: ${cMap['Cancelled'] || 0}`,
        total > PAGE_SIZE ? `📄 Page ${page}/${totalPages}` : null,
        ``,
        `_Tap an order to view details:_`,
      ].filter(Boolean),
    }]);

    await ctx.editMessageText(text, {
      parse_mode: 'Markdown',
      ...ordersKeyboard(page, totalPages, filter, orderRows),
    }).catch(() => ctx.reply(text, {
      parse_mode: 'Markdown',
      ...ordersKeyboard(page, totalPages, filter, orderRows),
    }));
  });

  // ── Order detail view ─────────────────────────────────────────────────────
  bot.action(/^order_detail:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderId = ctx.match[1];

    try {
      const order = await findOwnOrder(ctx, orderId, true);
      if (!order) return ctx.reply('❌ Order not found in your account.');

      const theme   = getTheme(ctx.user);
      const product = order.productId;
      const shortId = orderId.slice(-8).toUpperCase();

      // ── Price breakdown ────────────────────────────────────────────────────
      const basePrice  = order.originalAmount || order.amount;
      const tierDis    = order.tierDiscount || 0;
      const tierPct    = order.tierDiscountPct || 0;
      const promoDis   = order.promoDiscount || 0;
      const charged    = order.amount;
      const hasDiscount = tierDis > 0 || promoDis > 0 || basePrice !== charged;

      const breakdownLines = [];
      if (!hasDiscount) {
        breakdownLines.push(``, `💰 Charged: *${price(charged)}*`);
      }
      if (hasDiscount) {
        breakdownLines.push(``, `💰 *Price Breakdown:*`);
        breakdownLines.push(`  Base: ${price(basePrice)}`);
        if (tierDis > 0) breakdownLines.push(`  🏷 Tier Discount (${tierPct}%): −${price(tierDis)}`);
        if (order.promoCode) breakdownLines.push(`  🎟 Promo ${order.promoCode}: −${price(promoDis)}`);
        breakdownLines.push(`  ──────────────`);
        breakdownLines.push(`  ✨ Charged: *${price(charged)}*`);
      }

      // ── Delivery info (checkoutData array or legacy gameId) ───────────────
      let gameIdLine = null;
      if (order.checkoutData && order.checkoutData.length > 0) {
        gameIdLine = order.checkoutData
          .map((d) => `📋 ${d.label}: ${theme.format.code(d.value)}`)
          .join('\n');
      } else if (order.gameId) {
        gameIdLine = `🎮 Game ID: ${theme.format.code(order.gameId)}${order.zoneId ? ` / Zone: ${order.zoneId}` : ''}`;
      }

      // ── Delivered code ─────────────────────────────────────────────────────
      const deliveryLines = [];
      if (order.status === 'Success' && order.deliveredData) {
        deliveryLines.push(``, `📬 *Delivered:*`);
        deliveryLines.push(theme.format.code(order.deliveredData));
      }

      // ── Cancel reason ──────────────────────────────────────────────────────
      const cancelLine = order.status === 'Cancelled' && order.cancelReason
        ? [``, `❌ *Reason:* ${order.cancelReason}`]
        : [];

      const lines = [
        `🆔 Order: ${theme.format.code(shortId)}`,
        `📦 *${product?.name || 'Unknown Product'}*`,
        order.variantName ? `🧩 Variant: *${order.variantName}*` : null,
        gameIdLine,
        `📊 Status: ${statusBadge(order.status)}`,
        `🗂 Type: ${product?.productType === 'DigitalCode' ? '🎁 Digital Code' : '🎮 Direct Top-up'}`,
        `🕐 Placed: ${formatDate(order.timestamp)}`,
        ...breakdownLines,
        order.transactionId ? `🧾 Payment Ref: ${theme.format.code(order.transactionId)}` : null,
        order.refundTransactionId ? `↩️ Refund Ref: ${theme.format.code(order.refundTransactionId)}` : null,
        ...deliveryLines,
        ...cancelLine,
      ].filter(Boolean);

      const text = buildMessage(theme, [{ title: '📦 Order Details', lines }]);

      // ── Buttons ────────────────────────────────────────────────────────────
      const buttons = [];
      if (['Pending', 'Processing'].includes(order.status)) {
        buttons.push([Markup.button.callback('📍 Track Live Status', `track_show:${orderId}`)]);
      }
      if (order.status === 'Pending') {
        buttons.push([Markup.button.callback('❌ Cancel This Order', `user_cancel_order:${orderId}`)]);
      }
      if (order.status === 'Success' && product?.isActive) {
        buttons.push([Markup.button.callback('🔄 Reorder', `order_reorder:${orderId}`)]);
      }
      if (order.status === 'Success' && order.deliveredData) {
        buttons.push([Markup.button.callback('📋 Copy Code', `order_copy_code:${orderId}`)]);
      }
      // Explicit parent: nav:back would pop my_orders and land on main.
      buttons.push(Nav.backHomeRow('nav:go:my_orders', '🔙 My Orders'));

      await ctx.reply(text, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(buttons),
      });
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });

  // ── Copy delivered code (resend cleanly) ──────────────────────────────────
  bot.action(/^order_copy_code:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('Sending code...');
    const orderId = ctx.match[1];
    const order = await findOwnOrder(ctx, orderId);
    if (!order?.deliveredData) return ctx.reply('❌ No code available for this order in your account.');

    await ctx.reply(
      `📬 *Your Game Code*\n\n` +
      `📦 Order: \`${orderId.slice(-8).toUpperCase()}\`\n\n` +
      `\`${order.deliveredData}\`\n\n` +
      `_Keep this code safe!_`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── Reorder ────────────────────────────────────────────────────────────────
  bot.action(/^order_reorder:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('Loading product...');
    const orderId = ctx.match[1];

    try {
      const order = await findOwnOrder(ctx, orderId, true);
      if (!order?.productId) return ctx.reply('❌ Order not found in your account.');
      if (!order.productId.isActive) {
        return ctx.reply('❌ This product is no longer available.');
      }
      if (!order.productId.isInStock()) {
        return ctx.reply('❌ This product is currently out of stock.');
      }

      ctx.session.orderProductId = order.productId._id.toString();
      ctx.session.orderProduct   = null;
      // Reorder the same variant when the original order had one.
      ctx.session.orderVariantId = order.variantId || null;
      ctx.session.orderVariantProductId = order.variantId ? order.productId._id.toString() : null;

      await ctx.reply(
        `🔄 *Reordering:* ${order.productId.name}`,
        { parse_mode: 'Markdown' }
      );
      await ctx.scene.enter('order_scene');
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });

  // ── User self-cancel ───────────────────────────────────────────────────────
  bot.action(/^user_cancel_order:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderId = ctx.match[1];
    const { cancelAndRefund } = require('../services/OrderService');

    try {
      const own = await findOwnOrder(ctx, orderId);
      if (!own) return ctx.reply('❌ Order not found in your account.');
      await cancelAndRefund(orderId, ctx.from.id, 'Cancelled by customer');
      await ctx.editMessageText(
        `❌ *Order Cancelled*\n\nYour order \`${orderId.slice(-8).toUpperCase()}\` has been cancelled.\n_Your wallet refund has been processed._`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([Nav.backHomeRow('nav:go:my_orders', '🔙 My Orders')]) }
      );
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });
};

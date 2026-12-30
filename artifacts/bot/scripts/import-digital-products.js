/**
 * Safe, idempotent importer for the reviewed digital-products.json catalog.
 *
 * Default: dry-run only. Pass --apply to create missing categories/products.
 * Existing products are never overwritten.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { config } = require('../config/settings');
const Catalog = require('../src/models/Catalog');
const Product = require('../src/models/Product');

const sourcePath = path.join(__dirname, '..', 'data', 'digital-products.json');
const payload = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const apply = process.argv.includes('--apply');

function warrantyDays(note = '') {
  const match = String(note).match(/^(\d+)\s+days?$/i);
  if (match) return Number(match[1]);
  const months = String(note).match(/^(\d+)\s+months?$/i);
  if (months) return Number(months[1]) * 30;
  const years = String(note).match(/^(\d+)\s+years?$/i);
  if (years) return Number(years[1]) * 365;
  return 0;
}

async function main() {
  await mongoose.connect(config.db.uri, { serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 });
  console.log('[DB] Connected to MongoDB (importer isolated; no application index sync).');
  const rootName = payload.catalog || 'Digital Products';
  const rootExisting = await Catalog.findOne({ name: rootName });
  const root = rootExisting || (apply
    ? await Catalog.create({ name: rootName, emoji: '💻', description: 'Digital subscriptions, software and AI services.' })
    : null);

  let createdCategories = 0;
  let existingCategories = rootExisting ? 1 : 0;
  let createdProducts = 0;
  let existingProducts = 0;

  const grouped = new Map();
  for (const item of payload.products) {
    if (!grouped.has(item.serviceName)) grouped.set(item.serviceName, []);
    grouped.get(item.serviceName).push(item);
  }

  for (const [serviceName, items] of grouped) {
    let category = await Catalog.findOne({ name: serviceName, parentCategory: root?._id || rootExisting?._id || null });
    if (!category) {
      if (apply) {
        const parent = root || await Catalog.findOne({ name: rootName });
        category = await Catalog.create({ name: serviceName, parentCategory: parent._id, emoji: '📦' });
      }
      createdCategories += 1;
    } else {
      existingCategories += 1;
    }

    for (const item of items) {
      const name = `${serviceName} — ${item.planLabel}`;
      const existing = await Product.findOne({ category: serviceName, name }).select('_id').lean();
      if (existing) {
        existingProducts += 1;
        continue;
      }
      createdProducts += 1;
      if (!apply) continue;

      const warrantyNote = item.warrantyNote || '';
      await Product.create({
        name,
        category: serviceName,
        catalogId: category._id,
        region: 'Global',
        productType: 'DirectTopup',
        baseCurrency: 'MMK',
        baseCost: item.price,
        finalPrice: item.price,
        profitMode: 'fixedUnit',
        profitMargin: 0,
        pricingMode: 'Manual',
        stockCount: -1,
        warrantyDays: warrantyDays(warrantyNote),
        warrantyNote,
        accountSource: item.accountSource || '',
        planDuration: item.planDuration || '',
        accountType: item.accountType || '',
        description: [
          item.accountSource ? `Account: ${item.accountSource}` : '',
          item.accountType || '',
        ].filter(Boolean).join(' · '),
        isActive: true,
        status: 'active',
        deliveryMode: 'Manual',
        sortOrder: 0,
      });
    }
  }

  console.log(JSON.stringify({
    mode: apply ? 'APPLY' : 'DRY_RUN',
    sourceProducts: payload.products.length,
    serviceCategories: grouped.size,
    createdCategories,
    existingCategories,
    createdProducts,
    existingProducts,
    note: apply ? 'Missing records inserted; existing products left unchanged.' : 'No database writes performed. Re-run with --apply only after reviewing this preview.',
  }, null, 2));
}

main()
  .catch((error) => {
    console.error('[Digital Product Import] Failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });

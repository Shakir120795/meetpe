// Postgres init — idempotent schema creation, safe under serverless
// concurrency (CREATE TABLE IF NOT EXISTS; concurrent cold starts may race
// briefly on catalog creation, so ensureDb retries once on failure).
// SAFE MODE: never drops tables or deletes data.
require('dotenv').config();
const db = require('./pg');
const SCHEMA_SQL = require('./schema');

let readyPromise = null;

async function initOnce() {
  await db.exec(SCHEMA_SQL);
  // Seed notification templates (formerly initNotificationTemplates in server.js)
  const templates = [
    ['order_placed', 'Order Confirmed', '✅ *Order Confirmed!* — {SHOP_NAME}\n\nOrder #{ORDER_ID}\nTotal: ₹{TOTAL}\nETA: ~30 minutes 🛵\n\n📍 Delivery to:\n{ADDRESS}\n\nThank you for ordering!', 'whatsapp,email'],
    ['order_preparing', 'Order Preparing', "👨‍🍳 *Your order is being prepared* — {SHOP_NAME}\n\nOrder #{ORDER_ID}\nWe're cleaning + cutting your meat fresh right now.", 'whatsapp,sms'],
    ['order_out_for_delivery', 'Out for Delivery', '🛵 *Out for delivery!* — {SHOP_NAME}\n\nOrder #{ORDER_ID}\nYour fresh meat is on the way. ETA: {ETA} minutes.\n\nTotal: ₹{TOTAL}', 'whatsapp,sms'],
    ['order_delivered', 'Order Delivered', '✅ *Order Delivered* — {SHOP_NAME}\n\nOrder #{ORDER_ID}\nThank you for ordering! Enjoy your fresh meat 🥩\n\nIf any issue, reply within 2 hours with a photo.', 'whatsapp,email,sms'],
    ['order_cancelled', 'Order Cancelled', '❌ *Order Cancelled* — {SHOP_NAME}\n\nOrder #{ORDER_ID}\nYour order has been cancelled. Refund will be processed shortly.', 'whatsapp,email'],
  ];
  for (const [name, subject, body, channels] of templates) {
    await db.run(
      'INSERT INTO notification_templates (name, subject, body, channels, active) VALUES (?, ?, ?, ?, 1) ON CONFLICT (name) DO NOTHING',
      [name, subject, body, channels]
    );
  }
  const { ensureData } = require('../data/store');
  await ensureData();
}

function ensureDb() {
  if (!readyPromise) {
    readyPromise = (async () => {
      try {
        await initOnce();
      } catch (e) {
        // Concurrent cold starts can collide creating tables/indexes; the
        // winner finishes, we retry once and then everything exists.
        console.warn('DB init retry after:', e.message);
        await new Promise((r) => setTimeout(r, 500));
        await initOnce();
      }
      console.log('✅ DB ready (Postgres)');
    })().catch((e) => {
      readyPromise = null; // allow next request to retry
      throw e;
    });
  }
  return readyPromise;
}

db.ensureDb = ensureDb;

if (require.main === module) {
  ensureDb()
    .then(async () => {
      const tables = await db.all(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
      );
      console.log(`📊 ${tables.length} tables: ${tables.map((t) => t.table_name).join(', ')}`);
      await db.pool().end();
    })
    .catch((e) => {
      console.error('❌ DB init failed:', e.message);
      process.exit(1);
    });
}

module.exports = db;

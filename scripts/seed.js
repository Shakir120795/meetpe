// Seed/init the Postgres database: creates schema (idempotent) and seeds
// catalog/coupons/settings/stock from data/*.json if tables are empty.
// Usage: DATABASE_URL=postgres://... node scripts/seed.js
require('dotenv').config();
const db = require('../src/db/init');

(async () => {
  await db.ensureDb();
  for (const t of ['catalog_items', 'coupons', 'stock_state', 'customers', 'orders']) {
    const row = await db.get(`SELECT COUNT(*) AS count FROM ${t}`);
    console.log(`${t}: ${row.count}`);
  }
  const settings = await db.get('SELECT COUNT(*) AS count FROM app_settings');
  console.log(`app_settings: ${settings.count}`);
  await db.pool().end();
  console.log('✅ Seed/init complete');
})().catch((e) => {
  console.error('❌ Seed failed:', e.message);
  process.exit(1);
});

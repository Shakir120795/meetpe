// Postgres-backed store for the former JSON files (catalog / stock / coupons /
// settings), with a short-lived in-memory cache.
//
// Why a cache: the data modules expose synchronous getters used all over the
// route handlers and inside per-cart-item loops. ensureData() is awaited once
// per request (Express middleware / bot entry), after which the sync getters
// read the cache. Writes update the cache immediately and persist to Postgres;
// the cache is refreshed from the DB at most every CACHE_TTL_MS so other
// serverless instances pick up admin edits within ~30s.
const db = require('../db/pg');

const CACHE_TTL_MS = parseInt(process.env.DATA_CACHE_TTL_MS || '30000', 10);

const state = {
  catalog: null, // item[]
  stock: null, // { outOfStock: string[] }
  coupons: null, // coupon[]
  settingsRaw: null, // object as stored (merge-over-defaults happens in settings.js)
  loadedAt: 0,
  loading: null,
};

function seedJson(name) {
  try {
    return require(`../../data/${name}.json`);
  } catch (e) {
    return null;
  }
}

async function seedIfEmpty() {
  const [{ count: catCount }] = await db.all('SELECT COUNT(*) AS count FROM catalog_items');
  if (!catCount) {
    const items = seedJson('catalog') || [];
    for (let i = 0; i < items.length; i++) {
      await db.run(
        'INSERT INTO catalog_items (code, sort_order, data) VALUES (?, ?, ?::jsonb) ON CONFLICT (code) DO NOTHING',
        [items[i].code, i, JSON.stringify(items[i])]
      );
    }
    if (items.length) console.log(`🌱 Seeded catalog_items (${items.length} items)`);
  }
  const [{ count: couponCount }] = await db.all('SELECT COUNT(*) AS count FROM coupons');
  if (!couponCount) {
    const items = seedJson('coupons') || [];
    for (let i = 0; i < items.length; i++) {
      await db.run(
        'INSERT INTO coupons (code, sort_order, data) VALUES (?, ?, ?::jsonb) ON CONFLICT (code) DO NOTHING',
        [items[i].code, i, JSON.stringify(items[i])]
      );
    }
    if (items.length) console.log(`🌱 Seeded coupons (${items.length})`);
  }
  const settingsRow = await db.get('SELECT data FROM app_settings WHERE id = 1');
  if (!settingsRow) {
    const seed = seedJson('settings');
    if (seed) {
      await db.run(
        'INSERT INTO app_settings (id, data) VALUES (1, ?::jsonb) ON CONFLICT (id) DO NOTHING',
        [JSON.stringify(seed)]
      );
      console.log('🌱 Seeded app_settings');
    }
  }
  const [{ count: stockCount }] = await db.all('SELECT COUNT(*) AS count FROM stock_state');
  if (!stockCount) {
    const seed = seedJson('stock');
    const out = (seed && seed.outOfStock) || [];
    for (const code of out) {
      await db.run(
        'INSERT INTO stock_state (code, in_stock) VALUES (?, 0) ON CONFLICT (code) DO NOTHING',
        [code]
      );
    }
    if (out.length) console.log(`🌱 Seeded stock_state (${out.length} out of stock)`);
  }
}

async function loadAll() {
  await seedIfEmpty();
  const [catRows, couponRows, settingsRow, stockRows] = await Promise.all([
    db.all('SELECT data FROM catalog_items ORDER BY sort_order ASC, code ASC'),
    db.all('SELECT data FROM coupons ORDER BY sort_order ASC, code ASC'),
    db.get('SELECT data FROM app_settings WHERE id = 1'),
    db.all('SELECT code FROM stock_state WHERE in_stock = 0'),
  ]);
  state.catalog = catRows.map((r) => r.data);
  state.coupons = couponRows.map((r) => r.data);
  state.settingsRaw = settingsRow ? settingsRow.data : null;
  state.stock = { outOfStock: stockRows.map((r) => r.code) };
  state.loadedAt = Date.now();
}

// Await before using any sync getter. Cheap no-op while the cache is fresh.
async function ensureData(force = false) {
  if (!force && state.catalog && Date.now() - state.loadedAt < CACHE_TTL_MS) return;
  if (!state.loading) {
    state.loading = loadAll().finally(() => { state.loading = null; });
  }
  await state.loading;
}

function assertLoaded() {
  if (!state.catalog) {
    throw new Error('Data store not loaded — await ensureData() first (middleware does this per request)');
  }
}

// ---- sync cache getters (return copies so callers can mutate freely) ----
function getCatalogCache() {
  assertLoaded();
  return state.catalog.map((i) => ({ ...i }));
}
function getStockCache() {
  assertLoaded();
  return { outOfStock: [...state.stock.outOfStock] };
}
function getCouponsCache() {
  assertLoaded();
  return state.coupons.map((c) => ({ ...c }));
}
function getSettingsRawCache() {
  assertLoaded();
  return state.settingsRaw ? JSON.parse(JSON.stringify(state.settingsRaw)) : null;
}

// ---- async persistence (cache updated first, then DB) ----
async function saveCatalog(items) {
  assertLoaded();
  state.catalog = items.map((i) => ({ ...i }));
  state.loadedAt = Date.now();
  await db.tx(async (t) => {
    const codes = items.map((i) => i.code);
    if (codes.length) {
      await t.run(
        `DELETE FROM catalog_items WHERE code NOT IN (${codes.map(() => '?').join(',')})`,
        codes
      );
    } else {
      await t.run('DELETE FROM catalog_items');
    }
    for (let i = 0; i < items.length; i++) {
      await t.run(
        `INSERT INTO catalog_items (code, sort_order, data) VALUES (?, ?, ?::jsonb)
         ON CONFLICT (code) DO UPDATE SET sort_order = EXCLUDED.sort_order, data = EXCLUDED.data`,
        [items[i].code, i, JSON.stringify(items[i])]
      );
    }
  });
}

async function saveStock(stock) {
  assertLoaded();
  state.stock = { outOfStock: [...(stock.outOfStock || [])] };
  state.loadedAt = Date.now();
  await db.tx(async (t) => {
    await t.run('DELETE FROM stock_state');
    for (const code of state.stock.outOfStock) {
      await t.run('INSERT INTO stock_state (code, in_stock) VALUES (?, 0)', [code]);
    }
  });
}

async function saveCoupons(items) {
  assertLoaded();
  state.coupons = items.map((c) => ({ ...c }));
  state.loadedAt = Date.now();
  await db.tx(async (t) => {
    const codes = items.map((c) => c.code);
    if (codes.length) {
      await t.run(`DELETE FROM coupons WHERE code NOT IN (${codes.map(() => '?').join(',')})`, codes);
    } else {
      await t.run('DELETE FROM coupons');
    }
    for (let i = 0; i < items.length; i++) {
      await t.run(
        `INSERT INTO coupons (code, sort_order, data) VALUES (?, ?, ?::jsonb)
         ON CONFLICT (code) DO UPDATE SET sort_order = EXCLUDED.sort_order, data = EXCLUDED.data`,
        [items[i].code, i, JSON.stringify(items[i])]
      );
    }
  });
}

async function saveSettings(raw) {
  assertLoaded();
  state.settingsRaw = JSON.parse(JSON.stringify(raw));
  state.loadedAt = Date.now();
  await db.run(
    `INSERT INTO app_settings (id, data) VALUES (1, ?::jsonb)
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
    [JSON.stringify(raw)]
  );
}

module.exports = {
  ensureData,
  getCatalogCache,
  getStockCache,
  getCouponsCache,
  getSettingsRawCache,
  saveCatalog,
  saveStock,
  saveCoupons,
  saveSettings,
};

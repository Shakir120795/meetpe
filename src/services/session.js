// Per-customer chat session + cart, persisted in SQLite
const db = require('../db/init');

async function getSession(phone) {
  const row = (await db.get('SELECT * FROM sessions WHERE phone = ?', [phone]));
  if (!row) {
    return { phone, state: 'new', cart: [] };
  }
  return {
    phone,
    state: row.state || 'new',
    cart: row.cart_json ? JSON.parse(row.cart_json) : [],
  };
}

async function saveSession(phone, state, cart) {
  const stmt = { run: (...a) => db.run(`
    INSERT INTO sessions (phone, state, cart_json, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(phone) DO UPDATE SET
      state = excluded.state,
      cart_json = excluded.cart_json,
      updated_at = CURRENT_TIMESTAMP
  `, a), get: (...a) => db.get(`
    INSERT INTO sessions (phone, state, cart_json, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(phone) DO UPDATE SET
      state = excluded.state,
      cart_json = excluded.cart_json,
      updated_at = CURRENT_TIMESTAMP
  `, a), all: (...a) => db.all(`
    INSERT INTO sessions (phone, state, cart_json, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(phone) DO UPDATE SET
      state = excluded.state,
      cart_json = excluded.cart_json,
      updated_at = CURRENT_TIMESTAMP
  `, a) };
  (await stmt.run(phone, state, JSON.stringify(cart || [])));
}

async function clearSession(phone) {
  (await db.run('DELETE FROM sessions WHERE phone = ?', [phone]));
}

async function upsertCustomer(phone, fields = {}) {
  const existing = (await db.get('SELECT * FROM customers WHERE phone = ?', [phone]));
  if (!existing) {
    (await db.run('INSERT INTO customers (phone, name, address) VALUES (?, ?, ?)', [phone, fields.name || null, fields.address || null]));
    return;
  }
  if (fields.name)    (await db.run('UPDATE customers SET name = ? WHERE phone = ?', [fields.name, phone]));
  if (fields.address) (await db.run('UPDATE customers SET address = ? WHERE phone = ?', [fields.address, phone]));
}

async function getCustomer(phone) {
  return (await db.get('SELECT * FROM customers WHERE phone = ?', [phone]));
}

module.exports = { getSession, saveSession, clearSession, upsertCustomer, getCustomer };

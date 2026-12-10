// Postgres access layer (standard Postgres only — Supabase, EC2-local, anywhere).
// No Supabase Auth / RLS / proprietary SQL: the app owns its OTP + session tables,
// so the database can be pg_dump'ed and moved to any Postgres at any time.
//
// Call sites use a small async helper:
//   await db.get(sql, [params])  -> first row or undefined
//   await db.all(sql, [params])  -> array of rows
//   await db.run(sql, [params])  -> { changes, lastInsertRowid }
//   await db.exec(sql)           -> DDL / multi-statement
//   await db.tx(async (t) => { ... t.get/t.all/t.run ... })
// SQL is written with `?` placeholders (converted to $1..$n here, string-literal
// aware) so the converted call sites stay close to the original SQLite SQL.
const { Pool, types } = require('pg');

// COUNT(*)/SUM() come back as int8 strings and AVG/ROUND as numeric strings in
// node-postgres; the app (ported from SQLite) expects JS numbers.
types.setTypeParser(20, (v) => parseInt(v, 10)); // int8
types.setTypeParser(1700, (v) => parseFloat(v)); // numeric
types.setTypeParser(1082, (v) => v); // date -> 'YYYY-MM-DD' string (SQLite shape)

const TS_FMT = `'YYYY-MM-DD HH24:MI:SS'`;
const NOW_UTC = `to_char(now() AT TIME ZONE 'UTC', ${TS_FMT})`;

// Tables whose primary key column is `id` (for lastInsertRowid emulation).
const ID_TABLES = new Set([
  'orders', 'saved_addresses', 'rewards', 'reviews', 'support_tickets',
  'returns', 'subscriptions', 'subscription_orders', 'notifications',
  'notification_templates', 'vendors', 'vendor_products', 'vendor_payouts',
  'wallet_transactions', 'coupon_usage', 'admin_audit_log', 'chat_messages',
  'admin_notifications', 'rider_earnings', 'rider_cod', 'rider_ratings',
  'migrations',
]);

function sslConfig(url) {
  if (!url) return undefined;
  if (/sslmode=disable/i.test(url)) return false;
  if (/sslmode=(require|verify-ca|verify-full)/i.test(url) || /\.supabase\.(co|com)/i.test(url)) {
    // Supabase presents a cert chain Node does not bundle a CA for by default.
    return { rejectUnauthorized: false };
  }
  return undefined;
}

let pool = null;
function getPool() {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set (Postgres connection string required)');
  pool = new Pool({
    connectionString: url,
    ssl: sslConfig(url),
    // Serverless: one connection per instance (Supavisor transaction pooling
    // multiplexes server-side). EC2/pm2 long-running: a small pool.
    max: parseInt(process.env.PG_POOL_MAX || (process.env.VERCEL ? '1' : '5'), 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (e) => console.error('pg pool error:', e.message));
  return pool;
}

// Translate the few SQLite dialect pieces that remain in call-site SQL.
function translate(sql) {
  let s = String(sql);
  // INSERT OR IGNORE -> INSERT ... ON CONFLICT DO NOTHING
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) {
    s = s.replace(/^(\s*INSERT)\s+OR\s+IGNORE\s+(INTO)/i, '$1 $2');
    if (!/ON\s+CONFLICT/i.test(s)) s = s.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
  }
  // datetime('now') / datetime('now', '-7 days') / datetime('now', '+30 days')
  s = s.replace(
    /datetime\(\s*'now'\s*(?:,\s*'([+-]\d+)\s+(days?|hours?|minutes?|seconds?)'\s*)?\)/gi,
    (m, n, unit) => {
      if (!n) return NOW_UTC;
      const u = unit.replace(/s$/, '');
      return `to_char((now() AT TIME ZONE 'UTC') + interval '${n} ${u}', ${TS_FMT})`;
    }
  );
  // CURRENT_TIMESTAMP assigned into TEXT columns must keep the SQLite text
  // format ('YYYY-MM-DD HH:MM:SS', UTC) the rest of the app parses/compares.
  s = s.replace(/\bCURRENT_TIMESTAMP\b/g, NOW_UTC);
  // date('now','localtime') -> today in IST (shop timezone; timestamps are UTC text)
  s = s.replace(/date\(\s*'now'\s*,\s*'localtime'\s*\)/gi,
    "(now() AT TIME ZONE 'Asia/Kolkata')::date");
  // date(col,'localtime') -> IST calendar date of a UTC text timestamp
  s = s.replace(/date\(\s*([\w.]+)\s*,\s*'localtime'\s*\)/gi,
    "(($1::timestamp + interval '5 hours 30 minutes')::date)");
  // date(col) plain
  s = s.replace(/\bdate\(\s*([\w.]+)\s*\)/gi, "($1::timestamp::date)");
  // strftime('%H', col, 'localtime') -> IST hour text
  s = s.replace(/strftime\(\s*'%H'\s*,\s*([\w.]+)\s*,\s*'localtime'\s*\)/gi,
    "to_char($1::timestamp + interval '5 hours 30 minutes', 'HH24')");
  // SQLite LIKE is case-insensitive for ASCII; Postgres ILIKE matches that.
  s = s.replace(/\bLIKE\s*\?/gi, 'ILIKE ?');
  return s;
}

// Convert `?` placeholders to $1..$n, skipping single-quoted string literals.
function placeholders(sql) {
  let out = '';
  let n = 0;
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inStr) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") { out += sql[++i]; } else { inStr = false; }
      }
    } else if (ch === "'") {
      inStr = true;
      out += ch;
    } else if (ch === '?') {
      out += '$' + (++n);
    } else {
      out += ch;
    }
  }
  return out;
}

function prepare(sql) {
  return placeholders(translate(sql));
}

function sanitize(params) {
  return (params || []).map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0; // boolean-as-int columns
    return p;
  });
}

function makeApi(queryFn) {
  const api = {
    async query(sql, params) {
      return queryFn(prepare(sql), sanitize(params));
    },
    async get(sql, params) {
      const r = await api.query(sql, params);
      return r.rows[0];
    },
    async all(sql, params) {
      const r = await api.query(sql, params);
      return r.rows;
    },
    async run(sql, params) {
      let s = String(sql);
      const m = s.match(/^\s*INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(\w+)/i);
      if (m && ID_TABLES.has(m[1].toLowerCase()) && !/RETURNING/i.test(s)) {
        s = s.replace(/;?\s*$/, ' RETURNING id');
      }
      const r = await queryFn(prepare(s), sanitize(params));
      return {
        changes: r.rowCount,
        lastInsertRowid: r.rows && r.rows[0] ? r.rows[0].id : undefined,
      };
    },
    async exec(sql) {
      // DDL from schema.js is already Postgres; run as-is (multi-statement ok).
      return queryFn(String(sql), []);
    },
  };
  return api;
}

const db = makeApi((text, params) => getPool().query(text, params));

// Run fn inside a transaction. NOTE: with Supavisor transaction pooling this is
// fine (one server connection for the whole transaction). Do not use session
// features (LISTEN, advisory session locks, named prepared statements).
db.tx = async (fn) => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const t = makeApi((text, params) => client.query(text, params));
    const result = await fn(t);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
};

db.pool = getPool;
db._prepare = prepare; // exposed for tests

module.exports = db;

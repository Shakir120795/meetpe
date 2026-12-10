// App-level JSON snapshot backup of every Postgres table.
// NOTE: this is a convenience snapshot, not a substitute for real backups —
// use pg_dump (EC2) or Supabase backups for disaster recovery. On Vercel the
// file lands in /tmp and is ephemeral; the cron endpoint still exercises it.
const fs = require('fs');
const path = require('path');
const db = require('./pg');

const backupDir = process.env.BACKUP_DIR
  || (process.env.VERCEL ? '/tmp/meatpe-backups' : path.join(__dirname, '..', '..', 'data', 'backups'));

async function dumpAllTables() {
  const tables = await db.all(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
  );
  const dump = { exported_at: new Date().toISOString(), tables: {} };
  for (const { table_name } of tables) {
    dump.tables[table_name] = await db.all(`SELECT * FROM "${table_name}"`);
  }
  return dump;
}

async function createBackup() {
  try {
    await fs.promises.mkdir(backupDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
    const backupPath = path.join(backupDir, `meatpe-${timestamp}.json`);
    const dump = await dumpAllTables();
    await fs.promises.writeFile(backupPath, JSON.stringify(dump));
    console.log(`✅ Database backup created: ${backupPath}`);
    await cleanOldBackups(backupPath);
    return backupPath;
  } catch (error) {
    console.error('❌ Backup failed:', error.message);
    return null;
  }
}

async function exportToJSON() {
  return createBackup();
}

async function cleanOldBackups(excludePath = null) {
  try {
    const files = await fs.promises.readdir(backupDir);
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const file of files) {
      if (!file.startsWith('meatpe-') || !file.endsWith('.json')) continue;
      const filePath = path.join(backupDir, file);
      if (excludePath && path.resolve(filePath) === path.resolve(excludePath)) continue;
      const stats = await fs.promises.stat(filePath);
      if (stats.mtimeMs < cutoff) await fs.promises.unlink(filePath);
    }
  } catch (e) {
    console.warn('Backup cleanup failed:', e.message);
  }
}

function listBackups() {
  try {
    return fs.readdirSync(backupDir)
      .filter((f) => f.startsWith('meatpe-') && f.endsWith('.json'))
      .map((f) => {
        const p = path.join(backupDir, f);
        const st = fs.statSync(p);
        return { name: f, path: p, size: st.size, created: st.mtime };
      })
      .sort((a, b) => b.created - a.created);
  } catch (e) {
    return [];
  }
}

module.exports = { createBackup, exportToJSON, listBackups };

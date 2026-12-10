// Scheduled backup runner - to be called by cron or PM2 (EC2 mode)
require('dotenv').config();
const { createBackup, exportToJSON, listBackups } = require('./backup');
const db = require('./pg');

(async () => {
  console.log('🔄 Running scheduled backup...');
  console.log('Time:', new Date().toISOString());
  const backupPath = await createBackup();
  if (!backupPath) {
    console.error('❌ Backup failed');
    process.exit(1);
  }
  console.log('✅ Backup created successfully');
  if (new Date().getDay() === 0) {
    console.log('📄 Creating weekly JSON export...');
    await exportToJSON();
  }
  const backups = listBackups();
  console.log(`📦 Total backups: ${backups.length}`);
  if (backups.length > 0) {
    const totalSize = backups.reduce((sum, b) => sum + b.size, 0);
    console.log(`💾 Total backup size: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);
  }
  await db.pool().end();
})();

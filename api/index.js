// Vercel serverless entry — the Express app itself (no listen, no node-cron).
// Cron jobs run via Vercel Cron hitting /api/cron/<job> (see vercel.json).
module.exports = require('../src/server');

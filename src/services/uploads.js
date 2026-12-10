// Photo uploads, dual mode:
// - SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set  -> Supabase Storage bucket
//   (env SUPABASE_STORAGE_BUCKET, default 'photos'), returns public URL.
//   This is the Vercel/serverless path (no persistent disk there).
// - otherwise -> disk under public/photos (EC2/pm2 mode), returns /photos/<name>.
// Files arrive via multer memory storage in both modes.
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const uploadDir = path.join(__dirname, '..', '..', 'public', 'photos');

function supabaseConfigured() {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function makeFilename(originalname) {
  // Sanitize filename to prevent path traversal
  const sanitizedOriginal = path.basename(originalname || 'photo.jpg').replace(/[^a-zA-Z0-9._-]/g, '');
  const ext = path.extname(sanitizedOriginal).toLowerCase() || '.jpg';
  return Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext;
}

async function uploadFile(file) {
  const name = makeFilename(file.originalname);
  if (supabaseConfigured()) {
    const base = process.env.SUPABASE_URL.replace(/\/$/, '');
    const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'photos';
    await axios.post(`${base}/storage/v1/object/${bucket}/${name}`, file.buffer, {
      headers: {
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': file.mimetype || 'application/octet-stream',
        'x-upsert': 'false',
      },
      maxBodyLength: Infinity,
      timeout: 30000,
    });
    return `${base}/storage/v1/object/public/${bucket}/${name}`;
  }
  await fs.promises.mkdir(uploadDir, { recursive: true });
  await fs.promises.writeFile(path.join(uploadDir, name), file.buffer);
  return '/photos/' + name;
}

module.exports = { uploadFile, supabaseConfigured };

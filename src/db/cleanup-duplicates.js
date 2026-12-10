// Cleanup duplicate customers and migrate order addresses to saved_addresses
// One-off maintenance script (Postgres): node src/db/cleanup-duplicates.js
require('dotenv').config();
const { createBackup } = require('./backup');
const db = require('./init');

(async () => {
await db.ensureDb();

console.log('🔄 Starting data cleanup and migration...\n');

// STEP 1: Backup first
console.log('📦 Creating backup before cleanup...');
await createBackup();

// STEP 2: Merge duplicate customers (web: + whatsapp: prefixes)
console.log('\n🔍 Finding duplicate customers...');

const allCustomers = (await db.all('SELECT phone, name, wallet_balance, created_at FROM customers ORDER BY created_at ASC'));
const phoneMap = new Map(); // clean phone -> customer data

allCustomers.forEach(c => {
  const cleanPhone = c.phone.replace(/^(web:|whatsapp:)/, '');
  
  if (!phoneMap.has(cleanPhone)) {
    phoneMap.set(cleanPhone, {
      web: null,
      whatsapp: null,
      cleanPhone
    });
  }
  
  const entry = phoneMap.get(cleanPhone);
  if (c.phone.startsWith('web:')) {
    entry.web = c;
  } else if (c.phone.startsWith('whatsapp:')) {
    entry.whatsapp = c;
  }
});

// Find duplicates
const duplicates = [];
phoneMap.forEach((entry, cleanPhone) => {
  if (entry.web && entry.whatsapp) {
    duplicates.push(entry);
  }
});

console.log(`Found ${duplicates.length} duplicate customers\n`);

if (duplicates.length > 0) {
  console.log('🔧 Merging duplicates...');
  
  for (const dup of duplicates) {
    const webPhone = dup.web.phone;
    const waPhone = dup.whatsapp.phone;
    
    console.log(`  Merging: ${waPhone} -> ${webPhone}`);
    console.log(`    Web name: ${dup.web.name || '(empty)'}`);
    console.log(`    WhatsApp name: ${dup.whatsapp.name || '(empty)'}`);
    
    // Use better name (non-empty, longer one)
    let betterName = dup.web.name || dup.whatsapp.name;
    if (dup.whatsapp.name && dup.whatsapp.name.length > (dup.web.name || '').length) {
      betterName = dup.whatsapp.name;
    }
    
    // Merge wallet balances
    const totalWallet = (dup.web.wallet_balance || 0) + (dup.whatsapp.wallet_balance || 0);
    
    // Update web: entry with merged data
    (await db.run(`
      UPDATE customers 
      SET name = ?, wallet_balance = ?
      WHERE phone = ?
    `, [betterName, totalWallet, webPhone]));
    
    // Update all orders from whatsapp: to web:
    (await db.run('UPDATE orders SET phone = ? WHERE phone = ?', [webPhone, waPhone]));
    
    // Update all saved_addresses from whatsapp: to web:
    (await db.run('UPDATE saved_addresses SET phone = ? WHERE phone = ?', [webPhone, waPhone]));
    
    // Update all reviews from whatsapp: to web:
    (await db.run('UPDATE reviews SET phone = ? WHERE phone = ?', [webPhone, waPhone]));
    
    // Update all rewards from whatsapp: to web:
    (await db.run('UPDATE rewards SET phone = ? WHERE phone = ?', [webPhone, waPhone]));
    
    // Delete whatsapp: customer entry
    (await db.run('DELETE FROM customers WHERE phone = ?', [waPhone]));
    
    console.log(`    ✅ Merged successfully (Name: ${betterName}, Wallet: ₹${totalWallet})\n`);
  }
}

// STEP 3: Migrate order addresses to saved_addresses
console.log('\n📍 Migrating order addresses to saved_addresses...');

const allOrders = (await db.all(`
  SELECT DISTINCT phone, address 
  FROM orders 
  WHERE address IS NOT NULL AND address != ''
  ORDER BY phone, created_at DESC
`));

const addressMap = new Map(); // phone -> Set of addresses

allOrders.forEach(o => {
  if (!addressMap.has(o.phone)) {
    addressMap.set(o.phone, new Set());
  }
  addressMap.get(o.phone).add(o.address);
});

let migratedCount = 0;

for (const [phone, addresses] of addressMap) {
  const existing = (await db.all('SELECT address FROM saved_addresses WHERE phone = ?', [phone]));
  const existingAddresses = new Set(existing.map(a => a.address.trim().toLowerCase()));
  
  let isFirst = existing.length === 0; // First address becomes default
  
  for (const address of addresses) {
    const cleanAddr = address.trim();
    if (!cleanAddr || cleanAddr.length < 5) continue; // Skip invalid addresses
    
    // Check if already exists (case-insensitive)
    if (existingAddresses.has(cleanAddr.toLowerCase())) {
      continue; // Skip duplicate
    }
    
    try {
      (await db.run(`
        INSERT INTO saved_addresses (phone, tag, address, is_default)
        VALUES (?, ?, ?, ?)
      `, [phone, 'Home', cleanAddr, isFirst ? 1 : 0]));
      
      migratedCount++;
      isFirst = false;
      existingAddresses.add(cleanAddr.toLowerCase());
      
      console.log(`  ✅ Migrated address for ${phone}: ${cleanAddr.substring(0, 50)}...`);
    } catch (e) {
      console.warn(`  ⚠️  Failed to migrate address: ${e.message}`);
    }
  }
}

console.log(`\n✅ Migrated ${migratedCount} addresses to saved_addresses table\n`);

// STEP 4: Final stats
console.log('📊 Final Statistics:');
const stats = {
  customers: (await db.get('SELECT COUNT(*) as count FROM customers')).count,
  orders: (await db.get('SELECT COUNT(*) as count FROM orders')).count,
  saved_addresses: (await db.get('SELECT COUNT(*) as count FROM saved_addresses')).count,
  reviews: (await db.get('SELECT COUNT(*) as count FROM reviews')).count
};

console.log(`  Customers: ${stats.customers}`);
console.log(`  Orders: ${stats.orders}`);
console.log(`  Saved Addresses: ${stats.saved_addresses}`);
console.log(`  Reviews: ${stats.reviews}`);

console.log('\n✅ Cleanup and migration completed successfully!');
console.log('📦 Backup was created before any changes');
await db.pool().end();
})().catch((e) => { console.error(e); process.exit(1); });
console.log('🔄 Please restart the server: pm2 restart meetpe\n');

'use strict';

// ============================================================================
// DB_CENTRAL — POOL CENTRALIZADO + SCHEMA CONSOLIDADO (MÓDULOS 1 A 8 + M9)
// Dependências: pg
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL,
//   DB_POOL_MAX, DB_IDLE_TIMEOUT, DB_CONN_TIMEOUT
// ============================================================================

const { Pool } = require('pg');

let _pool = null;

function getPool() {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
      max: parseInt(process.env.DB_POOL_MAX || '20', 10),
      idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000', 10),
      connectionTimeoutMillis: parseInt(process.env.DB_CONN_TIMEOUT || '10000', 10),
    });
    _pool.on('error', (err) => {
      console.error('[DB] Erro inesperado no pool:', err.message);
    });
  }
  return _pool;
}

async function query(text, params) {
  return getPool().query(text, params);
}

async function transaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function close() {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}

// ----------------------------------------------------------------------------
// SCHEMA CONSOLIDADO — M1 A M8 + NOVAS ESTRUTURAS M9
// ----------------------------------------------------------------------------

async function initAll() {
  const db = getPool();

  // ---- M1: USERS, USER_STATES, VERIFICATION_ATTEMPTS, MODULE_CONFIGS ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      jid TEXT PRIMARY KEY,
      push_name TEXT,
      access_granted BOOLEAN DEFAULT FALSE,
      access_granted_at TIMESTAMPTZ,
      welcome_sent BOOLEAN DEFAULT FALSE,
      balance NUMERIC(12,2) DEFAULT 0,
      bonus_balance NUMERIC(12,2) DEFAULT 0,
      role TEXT DEFAULT 'Cliente',
      referrer TEXT,
      pending_referral_code TEXT,
      commission_percent NUMERIC(5,2) DEFAULT 10,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance NUMERIC(12,2) DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'Cliente';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_referral_code TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_percent NUMERIC(5,2) DEFAULT 10;
    CREATE INDEX IF NOT EXISTS idx_users_referrer ON users(referrer);
    CREATE INDEX IF NOT EXISTS idx_users_access ON users(access_granted);

    CREATE TABLE IF NOT EXISTS user_states (
      jid TEXT PRIMARY KEY,
      module TEXT,
      state TEXT,
      data JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS verification_attempts (
      id SERIAL PRIMARY KEY,
      jid TEXT NOT NULL,
      in_channel BOOLEAN,
      in_group BOOLEAN,
      granted BOOLEAN,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_verification_attempts_jid ON verification_attempts(jid);

    CREATE TABLE IF NOT EXISTS module_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M2: PAGAMENTOS PIX, LEMBRETES, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m2_payments (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'topup',
      product_name TEXT,
      amount NUMERIC(12,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      pix_code TEXT,
      qr_code_image TEXT,
      provider_payment_id TEXT,
      provider_txid TEXT,
      expires_at TIMESTAMPTZ,
      paid_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m2_payments_jid ON m2_payments(jid);
    CREATE INDEX IF NOT EXISTS idx_m2_payments_status ON m2_payments(status);
    CREATE INDEX IF NOT EXISTS idx_m2_payments_jid_status ON m2_payments(jid, status);
    CREATE INDEX IF NOT EXISTS idx_m2_payments_expires ON m2_payments(status, expires_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_m2_payments_provider_pid
      ON m2_payments(provider_payment_id) WHERE provider_payment_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS m2_reminders (
      payment_id TEXT PRIMARY KEY REFERENCES m2_payments(id) ON DELETE CASCADE,
      jid TEXT NOT NULL,
      scheduled_at TIMESTAMPTZ NOT NULL,
      sent BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m2_reminders_sent ON m2_reminders(sent, scheduled_at);

    CREATE TABLE IF NOT EXISTS m2_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M3: PRODUTOS, COMPRAS, CREDENCIAIS, CÓDIGOS, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m3_products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      price NUMERIC(12,2) NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      category TEXT,
      image_url TEXT,
      activation_url TEXT,
      visible BOOLEAN DEFAULT TRUE,
      active BOOLEAN DEFAULT TRUE,
      sort_order INTEGER DEFAULT 0,
      emoji TEXT DEFAULT '📦',
      validity_date TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS emoji TEXT DEFAULT '📦';
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS validity_date TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_m3_products_active ON m3_products(active, visible, sort_order);
    CREATE INDEX IF NOT EXISTS idx_m3_products_stock ON m3_products(stock) WHERE stock > 0;

    CREATE TABLE IF NOT EXISTS m3_purchases (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      price_paid NUMERIC(12,2) NOT NULL,
      attempt_id TEXT,
      status TEXT NOT NULL DEFAULT 'processing',
      credentials_delivered BOOLEAN DEFAULT FALSE,
      delivered_at TIMESTAMPTZ,
      email TEXT,
      password TEXT,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS password TEXT;
    ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_m3_purchases_attempt
      ON m3_purchases(attempt_id) WHERE attempt_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_jid ON m3_purchases(jid);
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_product ON m3_purchases(product_id);
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_status ON m3_purchases(status);
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_created ON m3_purchases(created_at DESC);

    CREATE TABLE IF NOT EXISTS m3_credentials (
      jid TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      verified BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS m3_codes (
      jid TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      purchase_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS m3_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M4: BÔNUS, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m4_bonus_conversions (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      converted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m4_bonus_conv_jid ON m4_bonus_conversions(jid);

    CREATE TABLE IF NOT EXISTS m4_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M5: COMISSÕES, CONVERSÕES, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m5_commissions (
      id TEXT PRIMARY KEY,
      indicador_jid TEXT NOT NULL,
      indicado_jid TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      sale_amount NUMERIC(12,2) NOT NULL,
      percent NUMERIC(5,2) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_m5_comm_opid ON m5_commissions(operation_id);
    CREATE INDEX IF NOT EXISTS idx_m5_comm_indicador ON m5_commissions(indicador_jid);
    CREATE INDEX IF NOT EXISTS idx_m5_comm_indicado ON m5_commissions(indicado_jid);

    CREATE TABLE IF NOT EXISTS m5_conversions (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      converted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m5_conv_jid ON m5_conversions(jid);

    CREATE TABLE IF NOT EXISTS m5_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M6: CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m6_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M7: PREFERÊNCIAS DE ESTOQUE, NOTIFICAÇÕES, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m7_preferences (
      jid TEXT NOT NULL,
      product_id TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      activated_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (jid, product_id)
    );
    CREATE INDEX IF NOT EXISTS idx_m7_prefs_product ON m7_preferences(product_id, active);
    CREATE INDEX IF NOT EXISTS idx_m7_prefs_jid ON m7_preferences(jid, active);

    CREATE TABLE IF NOT EXISTS m7_restock_notifications (
      jid TEXT NOT NULL,
      product_id TEXT NOT NULL,
      event_hash TEXT NOT NULL,
      notified_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (jid, product_id, event_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_m7_restock_product ON m7_restock_notifications(product_id);

    CREATE TABLE IF NOT EXISTS m7_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M8: PUBLICAÇÕES NO CANAL, CONFIG ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS m8_published (
      event_key TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      product_id TEXT,
      purchase_id TEXT,
      channel_jid TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m8_pub_type ON m8_published(event_type);
    CREATE INDEX IF NOT EXISTS idx_m8_pub_status ON m8_published(status);
    CREATE INDEX IF NOT EXISTS idx_m8_pub_product ON m8_published(product_id);
    CREATE INDEX IF NOT EXISTS idx_m8_pub_purchase ON m8_published(purchase_id);

    CREATE TABLE IF NOT EXISTS m8_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- M9: HISTÓRICO FINANCEIRO UNIFICADO ----
  await db.query(`
    CREATE TABLE IF NOT EXISTS financial_history (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      balance_before NUMERIC(12,2),
      balance_after NUMERIC(12,2),
      bonus_before NUMERIC(12,2),
      bonus_after NUMERIC(12,2),
      reference_id TEXT,
      reference_type TEXT,
      description TEXT,
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fh_jid ON financial_history(jid, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_fh_type ON financial_history(operation_type);
    CREATE INDEX IF NOT EXISTS idx_fh_ref ON financial_history(reference_type, reference_id);
  `);
}

// ----------------------------------------------------------------------------
// CATÁLOGO DE ESTRUTURAS (para healthcheck)
// ----------------------------------------------------------------------------

const REQUIRED_TABLES = [
  'users', 'user_states', 'verification_attempts', 'module_configs',
  'm2_payments', 'm2_reminders', 'm2_configs',
  'm3_products', 'm3_purchases', 'm3_credentials', 'm3_codes', 'm3_configs',
  'm4_bonus_conversions', 'm4_configs',
  'm5_commissions', 'm5_conversions', 'm5_configs',
  'm6_configs',
  'm7_preferences', 'm7_restock_notifications', 'm7_configs',
  'm8_published', 'm8_configs',
  'financial_history',
];

const REQUIRED_COLUMNS = {
  users: [
    'jid', 'push_name', 'access_granted', 'welcome_sent',
    'balance', 'bonus_balance', 'role', 'referrer',
    'pending_referral_code', 'commission_percent',
  ],
  user_states: ['jid', 'module', 'state', 'data'],
  m2_payments: [
    'id', 'jid', 'amount', 'status', 'pix_code',
    'provider_payment_id', 'expires_at', 'paid_at',
  ],
  m3_products: [
    'id', 'name', 'price', 'stock', 'active', 'visible',
    'emoji', 'validity_date', 'activation_url',
  ],
  m3_purchases: [
    'id', 'jid', 'product_id', 'product_name', 'price_paid',
    'status', 'credentials_delivered', 'email', 'password', 'expires_at',
  ],
  m3_credentials: ['jid', 'email', 'password_enc', 'verified'],
  m3_codes: ['jid', 'code', 'attempts', 'expires_at', 'purchase_id'],
  m5_commissions: ['id', 'indicador_jid', 'indicado_jid', 'operation_id', 'amount'],
  m7_preferences: ['jid', 'product_id', 'active'],
  m8_published: ['event_key', 'event_type', 'status'],
  financial_history: [
    'id', 'jid', 'operation_type', 'amount',
    'reference_id', 'reference_type', 'created_at',
  ],
};

module.exports = {
  getPool,
  query,
  transaction,
  close,
  initAll,
  REQUIRED_TABLES,
  REQUIRED_COLUMNS,
};

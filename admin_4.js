'use strict';

// ============================================================================
// MÓDULO 4 — PAINEL ADMINISTRADOR — EDITOR DE BOTÕES, LINKS, DEEP LINKS E FLOWS
// Dependências: pg, admin_01.js
// Integração: membro_01.js .. membro_08.js (config tables + invalidateConfigCache)
// ============================================================================

const { Pool } = require('pg');
const admin01 = require('./admin_01');

// ═══════════════════════════════════════════════════════════════════════════
// BANCO DE DADOS
// ═══════════════════════════════════════════════════════════════════════════

let _pool = null;
function getPool() {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
    });
  }
  return _pool;
}

async function initSchema() {
  const db = getPool();
  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_4_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      admin_name TEXT,
      module_num INTEGER NOT NULL,
      item_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      old_value JSONB,
      new_value JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a4_hist_created ON admin_4_history(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_a4_hist_item ON admin_4_history(module_num, item_type, item_id);
  `);
}

let _initialized = false;
async function ensureInit() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
}

// ═══════════════════════════════════════════════════════════════════════════
// CONSTANTES
// ═══════════════════════════════════════════════════════════════════════════

const A4_IDS = {
  MENU: 'adm_4',
  MODULE_PREFIX: 'a4_m',
  BUTTON_PREFIX: 'a4_b_',

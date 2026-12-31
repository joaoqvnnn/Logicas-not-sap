'use strict';

// ============================================================================
// MÓDULO 6 — PAINEL ADMINISTRADOR — GERENCIAMENTO COMPLETO DE ESTOQUE
// Dependências: pg, admin_01.js, crypto (nativo)
// Integração: admin_05 (produtos), admin_07 (pagamentos/compras),
//             membro_07 (avisos estoque), membro_08 (notificações canal),
//             integracao.js (notifyProductRestock)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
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
    CREATE TABLE IF NOT EXISTS m6_stock_units (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      content JSONB NOT NULL DEFAULT '{}'::jsonb,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'available',
      reserved_by TEXT,
      reserved_at TIMESTAMPTZ,
      reservation_expires_at TIMESTAMPTZ,
      purchase_id TEXT,
      sold_at TIMESTAMPTZ,
      delivered_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
      created_by BIGINT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m6_units_product ON m6_stock_units(product_id);
    CREATE INDEX IF NOT EXISTS idx_m6_units_status ON m6_stock_units(status);
    CREATE INDEX IF NOT EXISTS idx_m6_units_prod_status ON m6_stock_units(product_id, status);
    CREATE INDEX IF NOT EXISTS idx_m6_units_reserved_by ON m6_stock_units(reserved_by);
    CREATE INDEX IF NOT EXISTS idx_m6_units_purchase ON m6_stock_units(purchase_id);
    CREATE INDEX IF NOT EXISTS idx_m6_units_created ON m6_stock_units(created_at DESC);

    CREATE TABLE IF NOT EXISTS m6_stock_history (
      id SERIAL PRIMARY KEY,
      product_id TEXT NOT NULL,
      unit_id TEXT,
      operation_type TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      telegram_id BIGINT,
      admin_name TEXT,
      jid TEXT,
      purchase_id TEXT,
      reason TEXT,
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m6_hist_product ON m6_stock_history(product_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_m6_hist_created ON m6_stock_history(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_m6_hist_op ON m6_stock_history(operation_type);

    CREATE TABLE IF NOT EXISTS m6_thresholds (
      product_id TEXT PRIMARY KEY,
      min_stock INTEGER DEFAULT 3,
      low_stock_warn INTEGER DEFAULT 5,
      notify_restock BOOLEAN DEFAULT TRUE,
      notify_channel BOOLEAN DEFAULT TRUE,
      notify_members BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS m6_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ═══════════════════════════════════════════════════════════════════════════
// IDENTIFICADORES
// ═══════════════════════════════════════════════════════════════════════════

const A6_IDS = {
  MENU: 'adm_6',
  DASH: 'a6_dash',
  ADD_LIST: 'a6_addlist_',
  ADD_PROD: 'a6_add_',
  UNITS_LIST: 'a6_unitslist_',
  UNITS_FILTER: 'a6_unitsf_',
  UNIT_VIEW: 'a6_u_',
  UNIT_EDIT: 'a6_ue_',
  UNIT_DEL: 'a6_ud_',
  UNIT_DELOK: 'a6_udok_',
  RESERV_LIST: 'a6_reslist',
  RESERV_VIEW: 'a6_resv_',
  RESERV_CANCEL: 'a6_resc_',
  SOLD_LIST: 'a6_soldlist',
  HIST_LIST: 'a6_hist_',
  HIST_PROD: 'a6_histp_',
  CLEAN_LIST: 'a6_cleanlist_',
  CLEAN_PROD: 'a6_clean_',
  CLEAN_OK: 'a6_cleanok_',
  LOW_LIST: 'a6_low',
  OUT_LIST: 'a6_out',
  THRESH_LIST: 'a6_thresh_',
  THRESH_EDIT: 'a6_thresh_e_',
  CONFIRM: 'a6_ok',
  CANCEL: 'a6_no',
  SKIP: 'a6_skip',
  BACK: 'a6_back',
  PAGE_PREFIX: 'a6_p_',
  IMPORT_CONFIRM: 'a6_imp_ok',
  IMPORT_CANCEL: 'a6_imp_no',
  RECONCILE: 'a6_recon',
};

const PERM = 'stock';
const PAGE_SIZE = 8;
const RESERVATION_TTL_MIN = 15;

// ═══════════════════════════════════════════════════════════════════════════
// UTILITÁRIOS
// ═══════════════════════════════════════════════════════════════════════════

function fmtBRL(v) {
  return `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;
}

function fmtDate(d) {
  if (!d) return '-';
  try {
    return new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return String(d);
  }
}

function escMd(s) {
  if (s === null || s === undefined) return '-';
  return String(s).replace(/([_*\[\]()`])/g, '\\$1');
}

function truncate(s, n = 40) {
  if (!s) return '';
  const t = String(s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function genUnitId() {
  return `unit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function bareNumber(jid) {
  if (!jid) return '';
  const m = String(jid).match(/^(\d+)/);
  return m ? m[1] : '';
}

function parseQty(text) {
  if (!/^\d+$/.test(String(text).trim())) return null;
  const n = parseInt(text, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePositiveIntOrZero(text) {
  if (!/^\d+$/.test(String(text).trim())) return null;
  const n = parseInt(text, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// ═══════════════════════════════════════════════════════════════════════════
// ESTADO (via admin_01)
// ═══════════════════════════════════════════════════════════════════════════

async function setState(telegramId, data) { await admin01.setAdminState(telegramId, 6, data); }
async function clearState(telegramId) { await admin01.clearAdminState(telegramId); }
async function getStateData(telegramId) {
  const st = await admin01.getAdminState(telegramId);
  if (!st || st.module !== 6) return null;
  return st.data || {};
}

// ═══════════════════════════════════════════════════════════════════════════
// SOCK / NOTIFICAÇÕES (integração M7 e M8)
// ═══════════════════════════════════════════════════════════════════════════

let _sockProvider = null;
function setSockProvider(fn) { _sockProvider = fn; }

function getSock() {
  if (typeof _sockProvider === 'function') {
    try { return _sockProvider(); } catch { /* ignore */ }
  }
  try {
    const integ = require('./integracao');
    if (typeof integ.getSock === 'function') return integ.getSock();
  } catch { /* ignore */ }
  return null;
}

async function notifyRestock(productId, restockAt) {
  const sock = getSock();
  if (!sock) {
    console.warn('[ADMIN6] notifyRestock: sock indisponível.');
    return { ok: false, reason: 'no_sock' };
  }
  // Preferir integracao.notifyProductRestock (dispara M7 + M8)
  try {
    const integ = require('./integracao');
    if (typeof integ.notifyProductRestock === 'function') {
      return await integ.notifyProductRestock(sock, {
        productId,
        restockAt: restockAt || new Date(),
      });
    }
  } catch (err) {
    console.error('[ADMIN6] Falha em integracao.notifyProductRestock:', err.message);
  }
  // Fallback direto
  const result = {};
  try {
    const m7 = require('./membro_07');
    if (m7 && typeof m7.notifyRestock === 'function') {
      result.members = await m7.notifyRestock(sock, productId);
    }
  } catch (err) { result.members_error = err.message; }
  try {
    const m8 = require('./membro_08');
    if (m8 && typeof m8.notifyRestock === 'function') {
      result.channel = await m8.notifyRestock(sock, { productId, restockAt: restockAt || new Date() });
    }
  } catch (err) { result.channel_error = err.message; }
  return { ok: true, ...result };
}

// ═══════════════════════════════════════════════════════════════════════════
// HISTÓRICO
// ═══════════════════════════════════════════════════════════════════════════

async function logHistory({
  productId,
  unitId = null,
  operationType,
  quantity = 1,
  admin = null,
  jid = null,
  purchaseId = null,
  reason = null,
  metadata = {},
  client = null,
}) {
  const sql = `
    INSERT INTO m6_stock_history
      (product_id, unit_id, operation_type, quantity, telegram_id, admin_name, jid, purchase_id, reason, metadata)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
  `;
  const params = [
    productId, unitId, operationType, quantity,
    admin?.telegram_id || null,
    admin?.name || null,
    jid, purchaseId, reason, JSON.stringify(metadata || {}),
  ];
  try {
    if (client) await client.query(sql, params);
    else await getPool().query(sql, params);
  } catch (err) {
    console.error('[ADMIN6] logHistory:', err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// PRODUTO — HELPERS
// ═══════════════════════════════════════════════════════════════════════════

async function getProduct(productId) {
  const r = await getPool().query(
    'SELECT * FROM m3_products WHERE id = $1',
    [productId]
  );
  return r.rows[0] || null;
}

async function listProducts(limit = 20, search = null) {
  let sql = 'SELECT id, name, price, stock, category, emoji FROM m3_products WHERE deleted = FALSE';
  const params = [];
  if (search) {
    sql += ' AND (name ILIKE $1 OR id ILIKE $1)';
    params.push(`%${search}%`);
  }
  sql += ` ORDER BY sort_order ASC, name ASC LIMIT ${parseInt(limit, 10)}`;
  const r = await getPool().query(sql, params);
  return r.rows;
}

async function syncProductStock(productId, client = null) {
  const db = client || getPool();
  const res = await db.query(
    `UPDATE m3_products
     SET stock = (SELECT COUNT(*)::int FROM m6_stock_units WHERE product_id = $1 AND status = 'available'),
         updated_at = NOW()
     WHERE id = $1
     RETURNING stock`,
    [productId]
  );
  return res.rows[0]?.stock ?? 0;
}

async function getThreshold(productId) {
  const r = await getPool().query('SELECT * FROM m6_thresholds WHERE product_id = $1', [productId]);
  if (r.rows[0]) return r.rows[0];
  return {
    product_id: productId,
    min_stock: 3,
    low_stock_warn: 5,
    notify_restock: true,
    notify_channel: true,
    notify_members: true,
  };
}

async function setThreshold(productId, patch) {
  const db = getPool();
  const cur = await getThreshold(productId);
  const merged = { ...cur, ...patch };
  await db.query(
    `INSERT INTO m6_thresholds
      (product_id, min_stock, low_stock_warn, notify_restock, notify_channel, notify_members, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (product_id) DO UPDATE
     SET min_stock = $2, low_stock_warn = $3, notify_restock = $4,
         notify_channel = $5, notify_members = $6, updated_at = NOW()`,
    [
      productId,
      merged.min_stock, merged.low_stock_warn,
      merged.notify_restock, merged.notify_channel, merged.notify_members,
    ]
  );
  return merged;
}

// ═══════════════════════════════════════════════════════════════════════════
// UNITS — CRUD
// ═══════════════════════════════════════════════════════════════════════════

async function addUnits(productId, unitsContent, admin, opts = {}) {
  // unitsContent: array de objetos { content, notes }
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const product = await client.query('SELECT id, name FROM m3_products WHERE id = $1 FOR UPDATE', [productId]);
    if (product.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'product_not_found' };
    }

    const added = [];
    let skipped = 0;

    for (const u of unitsContent) {
      const content = u.content || {};
      if (!content || Object.keys(content).length === 0) { skipped += 1; continue; }
      // Duplicidade: comparar content JSON exato
      const dup = await client.query(
        `SELECT id FROM m6_stock_units
         WHERE product_id = $1 AND content = $2::jsonb AND status IN ('available','reserved')
         LIMIT 1`,
        [productId, JSON.stringify(content)]
      );
      if (dup.rows.length > 0) { skipped += 1; continue; }

      const id = genUnitId();
      await client.query(
        `INSERT INTO m6_stock_units (id, product_id, content, notes, status, created_by)
         VALUES ($1,$2,$3::jsonb,$4,'available',$5)`,
        [id, productId, JSON.stringify(content), u.notes || null, admin.telegram_id]
      );
      added.push(id);
    }

    await syncProductStock(productId, client);

    await logHistory({
      productId,
      unitId: null,
      operationType: 'entry',
      quantity: added.length,
      admin,
      reason: 'add_units',
      metadata: { added: added.length, skipped },
      client,
    });

    await client.query('COMMIT');

    // Notificar membros/canal (fora da transação)
    let notified = null;
    if (opts.notify !== false && added.length > 0) {
      try {
        notified = await notifyRestock(productId, new Date());
      } catch (err) {
        console.error('[ADMIN6] Falha ao notificar reposição:', err.message);
      }
    }

    return { ok: true, added: added.length, skipped, notified };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[ADMIN6] addUnits:', err.message);
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function listUnits(productId, { status = null, page = 0, search = null } = {}) {
  const db = getPool();
  const where = ['product_id = $1'];
  const params = [productId];
  let i = 2;

  if (status) {
    where.push(`status = $${i}`);
    params.push(status);
    i += 1;
  }
  if (search) {
    where.push(`(content::text ILIKE $${i} OR notes ILIKE $${i} OR id ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }
  const wSql = where.join(' AND ');
  const totalRes = await db.query(
    `SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE ${wSql}`, params
  );
  const total = totalRes.rows[0].c;
  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT * FROM m6_stock_units WHERE ${wSql}
     ORDER BY created_at DESC
     LIMIT $${i} OFFSET $${i + 1}`,
    params
  );
  return {
    rows: rowsRes.rows,
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  };
}

async function getUnit(unitId) {
  const r = await getPool().query('SELECT * FROM m6_stock_units WHERE id = $1', [unitId]);
  return r.rows[0] || null;
}

async function updateUnitContent(unitId, content, notes, admin) {
  const db = getPool();
  const u = await getUnit(unitId);
  if (!u) return { ok: false, error: 'not_found' };
  if (u.status !== 'available') return { ok: false, error: 'not_available_status' };
  await db.query(
    `UPDATE m6_stock_units SET content = $2::jsonb, notes = $3, updated_at = NOW() WHERE id = $1`,
    [unitId, JSON.stringify(content), notes || null]
  );
  await logHistory({
    productId: u.product_id,
    unitId,
    operationType: 'credential_update',
    admin,
  });
  return { ok: true };
}

async function deleteUnit(unitId, admin) {
  const db = getPool();
  const u = await getUnit(unitId);
  if (!u) return { ok: false, error: 'not_found' };
  if (u.status !== 'available') {
    return { ok: false, error: 'not_available_status' };
  }
  await db.query('DELETE FROM m6_stock_units WHERE id = $1', [unitId]);
  await syncProductStock(u.product_id);
  await logHistory({
    productId: u.product_id,
    unitId,
    operationType: 'deletion',
    admin,
  });
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════════════════
// RESERVA
// ═══════════════════════════════════════════════════════════════════════════

async function reserveUnit({ productId, jid, purchaseId = null, ttlMinutes = RESERVATION_TTL_MIN }) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const sel = await client.query(
      `SELECT * FROM m6_stock_units
       WHERE product_id = $1 AND status = 'available'
       ORDER BY created_at ASC
       LIMIT 1 FOR UPDATE`,
      [productId]
    );
    if (sel.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'no_stock' };
    }
    const unit = sel.rows[0];
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);
    await client.query(
      `UPDATE m6_stock_units
       SET status = 'reserved',
           reserved_by = $2,
           reserved_at = NOW(),
           reservation_expires_at = $3,
           purchase_id = COALESCE($4, purchase_id),
           updated_at = NOW()
       WHERE id = $1`,
      [unit.id, jid, expiresAt, purchaseId]
    );
    await syncProductStock(productId, client);
    await logHistory({
      productId,
      unitId: unit.id,
      operationType: 'reserve',
      jid,
      purchaseId,
      client,
    });
    await client.query('COMMIT');
    return { ok: true, unitId: unit.id, expiresAt };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function releaseReservation(unitId, reason = 'manual', admin = null) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const sel = await client.query('SELECT * FROM m6_stock_units WHERE id = $1 FOR UPDATE', [unitId]);
    if (sel.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'not_found' }; }
    const u = sel.rows[0];
    if (u.status !== 'reserved') {
      await client.query('ROLLBACK');
      return { ok: false, error: 'not_reserved' };
    }
    await client.query(
      `UPDATE m6_stock_units
       SET status = 'available',
           reserved_by = NULL,
           reserved_at = NULL,
           reservation_expires_at = NULL,
           purchase_id = CASE WHEN $2 = 'purchase_cancel' THEN NULL ELSE purchase_id END,
           updated_at = NOW()
       WHERE id = $1`,
      [unitId, reason]
    );
    await syncProductStock(u.product_id, client);
    await logHistory({
      productId: u.product_id,
      unitId,
      operationType: 'cancel_reservation',
      jid: u.reserved_by,
      purchaseId: u.purchase_id,
      reason,
      admin,
      client,
    });
    await client.query('COMMIT');
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function processExpiredReservations() {
  const db = getPool();
  const r = await db.query(
    `SELECT id FROM m6_stock_units
     WHERE status = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at < NOW()`
  );
  let count = 0;
  for (const row of r.rows) {
    const res = await releaseReservation(row.id, 'expired');
    if (res.ok) count += 1;
  }
  return count;
}

// ═══════════════════════════════════════════════════════════════════════════
// VENDA / ENTREGA
// ═══════════════════════════════════════════════════════════════════════════

async function markUnitSold(unitId, purchaseId, jid) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const sel = await client.query('SELECT * FROM m6_stock_units WHERE id = $1 FOR UPDATE', [unitId]);
    if (sel.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'not_found' }; }
    const u = sel.rows[0];
    if (u.status === 'sold' || u.status === 'delivered') {
      await client.query('ROLLBACK');
      return { ok: false, error: 'already_sold' };
    }
    await client.query(
      `UPDATE m6_stock_units
       SET status = 'sold',
           purchase_id = $2,
           reserved_by = $3,
           sold_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [unitId, purchaseId, jid]
    );
    await syncProductStock(u.product_id, client);
    await logHistory({
      productId: u.product_id,
      unitId,
      operationType: 'sale',
      jid,
      purchaseId,
      client,
    });
    await client.query('COMMIT');
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function markUnitDelivered(unitId, admin = null) {
  const db = getPool();
  const u = await getUnit(unitId);
  if (!u) return { ok: false, error: 'not_found' };
  if (u.status === 'delivered') return { ok: false, error: 'already_delivered' };
  await db.query(
    `UPDATE m6_stock_units SET status = 'delivered', delivered_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [unitId]
  );
  await logHistory({
    productId: u.product_id,
    unitId,
    operationType: 'delivery',
    jid: u.reserved_by,
    purchaseId: u.purchase_id,
    admin,
  });
  return { ok: true };
}

async function cancelUnit(unitId, admin = null, reason = 'cancelled') {
  const db = getPool();
  const u = await getUnit(unitId);
  if (!u) return { ok: false, error: 'not_found' };
  if (u.status === 'delivered' || u.status === 'sold') {
    return { ok: false, error: 'cannot_cancel_sold' };
  }
  await db.query(
    `UPDATE m6_stock_units SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [unitId]
  );
  await syncProductStock(u.product_id);
  await logHistory({
    productId: u.product_id,
    unitId,
    operationType: 'cancel',
    reason,
    admin,
  });
  return { ok: true };
}

/**
 * Consome uma unidade disponível para uma compra específica.
 * Chamado por admin_07 (pagamentos) ou por reconciliação após confirmação
 * de pagamento/compra.
 */
async function consumeUnitForPurchase({ purchaseId, productId, jid, admin = null }) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Já existe unidade vinculada?
    const existing = await client.query(
      'SELECT id FROM m6_stock_units WHERE purchase_id = $1 LIMIT 1',
      [purchaseId]
    );
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'already_linked', unitId: existing.rows[0].id };
    }

    // Prefere reservada do mesmo jid/purchase
    let sel = await client.query(
      `SELECT * FROM m6_stock_units
       WHERE product_id = $1 AND status = 'reserved' AND (purchase_id = $2 OR reserved_by = $3)
       ORDER BY reserved_at ASC LIMIT 1 FOR UPDATE`,
      [productId, purchaseId, jid]
    );
    // Fallback: pega uma disponível
    if (sel.rows.length === 0) {
      sel = await client.query(
        `SELECT * FROM m6_stock_units
         WHERE product_id = $1 AND status = 'available'
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [productId]
      );
    }
    if (sel.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'no_stock' };
    }
    const unit = sel.rows[0];
    await client.query(
      `UPDATE m6_stock_units
       SET status = 'sold', purchase_id = $2, reserved_by = $3, sold_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [unit.id, purchaseId, jid]
    );
    await syncProductStock(productId, client);
    await logHistory({
      productId,
      unitId: unit.id,
      operationType: 'sale',
      jid,
      purchaseId,
      admin,
      client,
    });
    await client.query('COMMIT');
    return { ok: true, unitId: unit.id };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// RECONCILIAÇÃO
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Reconcilia:
 *  1. m3_products.stock = COUNT(available units)
 *  2. Compras em m3_purchases sem unidade vinculada (auto-consome se disponível)
 */
async function reconcileAll({ autoConsume = false, admin = null } = {}) {
  const db = getPool();
  const summary = { syncedProducts: 0, consumed: 0, failed: [] };

  // 1. Sync product stock
  const prodRes = await db.query(`
    SELECT p.id,
      p.stock AS stock_field,
      COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) AS available
    FROM m3_products p
    WHERE p.deleted = FALSE
  `);
  for (const row of prodRes.rows) {
    if (Number(row.stock_field) !== Number(row.available)) {
      await db.query(
        `UPDATE m3_products SET stock = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, row.available]
      );
      summary.syncedProducts += 1;
    }
  }

  // 2. Auto-consume em compras sem unidade (opcional)
  if (autoConsume) {
    const purchRes = await db.query(`
      SELECT pu.id, pu.jid, pu.product_id
      FROM m3_purchases pu
      WHERE pu.status IN ('processing','completed','delivered')
        AND NOT EXISTS (SELECT 1 FROM m6_stock_units u WHERE u.purchase_id = pu.id)
      ORDER BY pu.created_at ASC
    `);
    for (const p of purchRes.rows) {
      const r = await consumeUnitForPurchase({
        purchaseId: p.id,
        productId: p.product_id,
        jid: p.jid,
        admin,
      });
      if (r.ok) summary.consumed += 1;
      else summary.failed.push({ purchaseId: p.id, error: r.error });
    }
  }
  return summary;
}

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD — CONSULTAS
// ═══════════════════════════════════════════════════════════════════════════

async function getDashboard() {
  const db = getPool();
  const q = [
    db.query(`SELECT COUNT(*)::int AS c FROM m3_products WHERE deleted = FALSE`),
    db.query(`SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE status = 'available'`),
    db.query(`SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE status = 'reserved'`),
    db.query(`SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE status = 'sold'`),
    db.query(`SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE status = 'delivered'`),
    db.query(`
      SELECT COUNT(*)::int AS c FROM m3_products p
      WHERE p.deleted = FALSE AND p.active = TRUE
        AND COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) = 0
    `),
    db.query(`
      SELECT COUNT(*)::int AS c FROM m3_products p
      LEFT JOIN m6_thresholds t ON t.product_id = p.id
      WHERE p.deleted = FALSE AND p.active = TRUE
        AND COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) BETWEEN 1 AND COALESCE(t.low_stock_warn, 5)
    `),
    db.query(`
      SELECT COALESCE(category,'(sem categoria)') AS cat,
             COUNT(*)::int AS prods
      FROM m3_products
      WHERE deleted = FALSE
      GROUP BY category
      ORDER BY prods DESC
      LIMIT 10
    `),
  ];
  const [prods, avail, reserv, sold, deliv, out, low, cat] = await Promise.all(q);
  return {
    totalProducts: prods.rows[0].c,
    available: avail.rows[0].c,
    reserved: reserv.rows[0].c,
    sold: sold.rows[0].c,
    delivered: deliv.rows[0].c,
    outOfStock: out.rows[0].c,
    lowStock: low.rows[0].c,
    byCategory: cat.rows,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// TELAS TELEGRAM
// ═══════════════════════════════════════════════════════════════════════════

async function sendOrEdit(bot, chatId, editMessageId, text, keyboard) {
  const opts = { parse_mode: 'Markdown', reply_markup: keyboard, disable_web_page_preview: true };
  if (editMessageId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: editMessageId, ...opts });
      return;
    } catch (err) {
      if (String(err.message || '').includes('message is not modified')) return;
    }
  }
  await bot.sendMessage(chatId, text, opts);
}

async function showMenu(bot, chatId, editMessageId = null) {
  const d = await getDashboard();
  const lines = [
    '📦 *GERENCIAMENTO DE ESTOQUE*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `🛍️ Produtos cadastrados: *${d.totalProducts}*`,
    `✅ Unidades disponíveis: *${d.available}*`,
    `⏳ Unidades reservadas: *${d.reserved}*`,
    `💰 Unidades vendidas: *${d.sold}*`,
    `📬 Unidades entregues: *${d.delivered}*`,
    `🔴 Produtos sem estoque: *${d.outOfStock}*`,
    `⚠️ Produtos com estoque baixo: *${d.lowStock}*`,
    '',
    '━━━━━━━━━━━━━━━━━━',
  ];

  const kb = {
    inline_keyboard: [
      [{ text: '➕ Adicionar Estoque', callback_data: A6_IDS.ADD_LIST + '0' }],
      [{ text: '📋 Visualizar Estoque', callback_data: A6_IDS.UNITS_LIST + '0' }],
      [{ text: '⏳ Reservas', callback_data: A6_IDS.RESERV_LIST }],
      [{ text: '💰 Vendidos/Entregues', callback_data: A6_IDS.SOLD_LIST }],
      [{ text: '⚠️ Estoque Baixo', callback_data: A6_IDS.LOW_LIST },
       { text: '🔴 Sem Estoque', callback_data: A6_IDS.OUT_LIST }],
      [{ text: '📜 Histórico', callback_data: A6_IDS.HIST_LIST }],
      [{ text: '⚙️ Limites e Alertas', callback_data: A6_IDS.THRESH_LIST }],
      [{ text: '🧹 Limpeza de Estoque', callback_data: A6_IDS.CLEAN_LIST + '0' }],
      [{ text: '🔄 Reconciliar Estoque', callback_data: A6_IDS.RECONCILE }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), kb);
}

// ─── Adicionar Estoque: seleção de produto ────────────────────────────────

async function showAddProductList(bot, chatId, page, editMessageId) {
  const products = await listProducts(50);
  if (products.length === 0) {
    await sendOrEdit(bot, chatId, editMessageId, '📭 Nenhum produto cadastrado.', {
      inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]],
    });
    return;
  }
  const start = page * PAGE_SIZE;
  const slice = products.slice(start, start + PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(products.length / PAGE_SIZE));

  const kb = slice.map((p) => [{
    text: `${p.emoji || '📦'} ${truncate(p.name, 30)} (${p.stock})`,
    callback_data: A6_IDS.ADD_PROD + p.id,
  }]);
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A6_IDS.ADD_LIST + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A6_IDS.ADD_LIST + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);

  await sendOrEdit(bot, chatId, editMessageId,
    `➕ *ADICIONAR ESTOQUE*\n\nPágina ${page + 1}/${totalPages}\n\nSelecione o produto:`,
    { inline_keyboard: kb }
  );
}

// ─── Adicionar Estoque: wizard ────────────────────────────────────────────

async function startAddWizard(bot, chatId, admin, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) { await bot.sendMessage(chatId, '❌ Produto não encontrado.'); return; }

  await setState(admin.telegram_id, {
    action: 'add_units',
    step: 'input',
    product_id: productId,
    product_name: p.name,
    parsed: [],
  });

  const text = [
    '➕ *ADICIONAR ESTOQUE*',
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    `🆔 \`${productId}\``,
    '',
    '📥 *Envie uma ou mais credenciais/linhas:*',
    '',
    '• Uma por linha → cada linha = 1 unidade',
    '• Formato recomendado: `email:senha` ou `login|senha`',
    '• Ou um JSON por linha: `{"email":"x","password":"y"}`',
    '• Ou texto simples (será salvo como `{content:"texto"}`)',
    '',
    'Você pode enviar várias linhas de uma vez. Serão processadas todas.',
    '',
    'Digite /cancelar para abortar.',
  ].join('\n');

  await sendOrEdit(bot, chatId, editMessageId, text, {
    inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A6_IDS.CANCEL }]],
  });
}

function parseCredentialLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Tenta JSON
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && Object.keys(obj).length > 0) {
        return { content: obj, notes: null };
      }
    } catch { /* continua */ }
  }

  // Formato email:senha
  if (trimmed.includes(':')) {
    const idx = trimmed.indexOf(':');
    const a = trimmed.slice(0, idx).trim();
    const b = trimmed.slice(idx + 1).trim();
    if (a && b) return { content: { login: a, password: b }, notes: null };
  }

  // Formato login|senha
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|').map((s) => s.trim());
    if (parts.length >= 2 && parts[0] && parts[1]) {
      const obj = { login: parts[0], password: parts[1] };
      if (parts[2]) obj.extra = parts.slice(2).join('|');
      return { content: obj, notes: null };
    }
  }

  // Texto simples
  return { content: { code: trimmed }, notes: null };
}

async function handleAddUnitsText(bot, chatId, admin, text) {
  const state = await getStateData(admin.telegram_id);
  if (!state || state.action !== 'add_units') return false;
  if (state.step !== 'input') return true;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(admin.telegram_id);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    await bot.sendMessage(chatId, '⚠️ Nenhuma linha válida recebida.');
    return true;
  }

  const parsed = [];
  const invalid = [];
  for (let i = 0; i < lines.length; i += 1) {
    const r = parseCredentialLine(lines[i]);
    if (!r) { invalid.push({ line: i + 1, raw: lines[i] }); continue; }
    parsed.push(r);
  }

  if (parsed.length === 0) {
    await bot.sendMessage(chatId, '⚠️ Nenhuma credencial válida identificada.');
    return true;
  }

  await setState(admin.telegram_id, { ...state, step: 'confirm', parsed });

  const preview = parsed.slice(0, 5).map((p, i) => {
    const c = p.content;
    const summary = c.email ? `${c.email} / ${'•'.repeat(4)}` :
      c.login ? `${c.login} / ${'•'.repeat(4)}` :
        c.code ? truncate(c.code, 40) :
          truncate(JSON.stringify(c), 40);
    return `${i + 1}. ${escMd(summary)}`;
  });

  const linesOut = [
    '📋 *PRÉVIA DA IMPORTAÇÃO*',
    '',
    `📝 Produto: *${escMd(state.product_name)}*`,
    '',
    `✅ Unidades válidas: *${parsed.length}*`,
    invalid.length > 0 ? `⚠️ Linhas inválidas: *${invalid.length}*` : '',
    '',
    preview.length < parsed.length ? `Primeiras ${preview.length} de ${parsed.length}:` : 'Prévia:',
    ...preview,
    parsed.length > 5 ? '\n_... e mais ' + (parsed.length - 5) + '_' : '',
    '',
    'Confirmar importação?',
  ].filter(Boolean).join('\n');

  await bot.sendMessage(chatId, linesOut, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Confirmar', callback_data: A6_IDS.IMPORT_CONFIRM }],
        [{ text: '❌ Cancelar', callback_data: A6_IDS.IMPORT_CANCEL }],
      ],
    },
  });
  return true;
}

// ─── Visualizar Estoque ───────────────────────────────────────────────────

async function showUnitsList(bot, chatId, productId, page, editMessageId) {
  if (!productId) {
    const products = await listProducts(30);
    const kb = products.map((p) => [{
      text: `${p.emoji || '📦'} ${truncate(p.name, 30)} (${p.stock})`,
      callback_data: A6_IDS.UNITS_LIST + p.id,
    }]);
    kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
    await sendOrEdit(bot, chatId, editMessageId,
      '📋 *VISUALIZAR ESTOQUE*\n\nSelecione um produto:',
      { inline_keyboard: kb }
    );
    return;
  }

  const p = await getProduct(productId);
  if (!p) { await bot.sendMessage(chatId, '❌ Produto não encontrado.'); return; }

  const { rows, total, totalPages } = await listUnits(productId, { page });
  const lines = [
    `📋 *ESTOQUE — ${escMd(p.name)}*`,
    '',
    `Total de unidades: *${total}*  •  Página ${page + 1}/${totalPages}`,
    '',
  ];
  const kb = [];
  for (const u of rows) {
    const statusIcon = {
      available: '✅', reserved: '⏳', sold: '💰',
      delivered: '📬', cancelled: '❌', unavailable: '🚫',
    }[u.status] || '•';
    const summary = u.content.email ? u.content.email :
      u.content.login ? u.content.login :
        u.content.code ? truncate(u.content.code, 30) :
          truncate(JSON.stringify(u.content), 30);
    lines.push(`${statusIcon} ${escMd(summary)}`);
    kb.push([{
      text: `${statusIcon} ${truncate(summary, 30)}`,
      callback_data: A6_IDS.UNIT_VIEW + u.id,
    }]);
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A6_IDS.UNITS_FILTER + productId + '_' + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A6_IDS.UNITS_FILTER + productId + '_' + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.UNITS_LIST }]);

  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ─── Unit View ────────────────────────────────────────────────────────────

async function showUnitView(bot, chatId, unitId, editMessageId) {
  const u = await getUnit(unitId);
  if (!u) { await bot.sendMessage(chatId, '❌ Unidade não encontrada.'); return; }
  const p = await getProduct(u.product_id);
  const statusIcon = {
    available: '✅ Disponível', reserved: '⏳ Reservado',
    sold: '💰 Vendido', delivered: '📬 Entregue',
    cancelled: '❌ Cancelado', unavailable: '🚫 Indisponível',
  }[u.status] || u.status;

  // Conteúdo — exibir parcialmente (proteger)
  const contentLines = [];
  for (const [k, v] of Object.entries(u.content || {})) {
    const val = k.toLowerCase().includes('pass') || k.toLowerCase().includes('senha')
      ? '•'.repeat(Math.min(8, String(v).length || 4))
      : truncate(String(v), 40);
    contentLines.push(`  ${k}: \`${escMd(val)}\``);
  }

  const lines = [
    '🔐 *UNIDADE DE ESTOQUE*',
    '',
    `🆔 \`${u.id}\``,
    `📝 Produto: *${escMd(p?.name || u.product_id)}*`,
    `📌 Status: ${statusIcon}`,
    '',
    '📦 *Conteúdo:*',
    ...contentLines,
    '',
    u.notes ? `📄 Notas: ${escMd(u.notes)}` : '',
    u.reserved_by ? `👤 Reservado por: \`${bareNumber(u.reserved_by)}\`` : '',
    u.reserved_at ? `📅 Reservado em: ${fmtDate(u.reserved_at)}` : '',
    u.reservation_expires_at ? `⏰ Expira em: ${fmtDate(u.reservation_expires_at)}` : '',
    u.purchase_id ? `🛒 Compra: \`${u.purchase_id}\`` : '',
    u.sold_at ? `💰 Vendido em: ${fmtDate(u.sold_at)}` : '',
    u.delivered_at ? `📬 Entregue em: ${fmtDate(u.delivered_at)}` : '',
    '',
    `📅 Criado em: ${fmtDate(u.created_at)}`,
  ].filter(Boolean).join('\n');

  const kb = [];
  if (u.status === 'available') {
    kb.push([
      { text: '✏️ Editar', callback_data: A6_IDS.UNIT_EDIT + u.id },
      { text: '🗑️ Excluir', callback_data: A6_IDS.UNIT_DEL + u.id },
    ]);
  }
  if (u.status === 'reserved') {
    kb.push([{ text: '❌ Cancelar Reserva', callback_data: A6_IDS.RESERV_CANCEL + u.id }]);
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.UNITS_FILTER + u.product_id + '_0' }]);

  await sendOrEdit(bot, chatId, editMessageId, lines, { inline_keyboard: kb });
}

// ─── Reservas ─────────────────────────────────────────────────────────────

async function showReservationsList(bot, chatId, editMessageId) {
  const r = await getPool().query(
    `SELECT u.*, p.name AS product_name
     FROM m6_stock_units u
     LEFT JOIN m3_products p ON p.id = u.product_id
     WHERE u.status = 'reserved'
     ORDER BY u.reserved_at DESC LIMIT 20`
  );
  const lines = ['⏳ *RESERVAS ATIVAS*', ''];
  const kb = [];
  if (r.rows.length === 0) lines.push('_Nenhuma reserva ativa._');
  else {
    for (const u of r.rows) {
      const exp = u.reservation_expires_at ? fmtDate(u.reservation_expires_at) : '-';
      lines.push(
        `🆔 \`${u.id}\``,
        `📝 ${escMd(u.product_name || u.product_id)}`,
        `👤 \`${bareNumber(u.reserved_by || '')}\``,
        `⏰ Expira: ${exp}`,
        ``
      );
      kb.push([{ text: `⏳ ${truncate(u.product_name || u.id, 30)}`, callback_data: A6_IDS.RESERV_VIEW + u.id }]);
    }
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ─── Vendidos/Entregues ───────────────────────────────────────────────────

async function showSoldList(bot, chatId, editMessageId) {
  const r = await getPool().query(
    `SELECT u.*, p.name AS product_name
     FROM m6_stock_units u
     LEFT JOIN m3_products p ON p.id = u.product_id
     WHERE u.status IN ('sold','delivered')
     ORDER BY u.sold_at DESC NULLS LAST, u.delivered_at DESC NULLS LAST LIMIT 20`
  );
  const lines = ['💰 *VENDIDOS / ENTREGUES*', ''];
  if (r.rows.length === 0) lines.push('_Nenhuma unidade vendida ainda._');
  else {
    for (const u of r.rows) {
      const st = u.status === 'delivered' ? '📬 Entregue' : '💰 Vendido';
      lines.push(
        `${st} — ${escMd(u.product_name || u.product_id)}`,
        `🆔 \`${u.id}\`  •  🛒 \`${u.purchase_id || '-'}\``,
        `📅 ${fmtDate(u.sold_at || u.delivered_at)}`,
        ``
      );
    }
  }
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), {
    inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]],
  });
}

// ─── Histórico ────────────────────────────────────────────────────────────

async function showHistoryList(bot, chatId, productId, editMessageId) {
  if (!productId) {
    const products = await listProducts(30);
    const kb = products.map((p) => [{
      text: `📜 ${truncate(p.name, 30)}`,
      callback_data: A6_IDS.HIST_PROD + p.id,
    }]);
    kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
    await sendOrEdit(bot, chatId, editMessageId,
      '📜 *HISTÓRICO DE MOVIMENTAÇÕES*\n\nSelecione o produto:',
      { inline_keyboard: kb }
    );
    return;
  }

  const p = await getProduct(productId);
  const r = await getPool().query(
    `SELECT * FROM m6_stock_history WHERE product_id = $1 ORDER BY created_at DESC LIMIT 30`,
    [productId]
  );
  const lines = [`📜 *HISTÓRICO — ${escMd(p?.name || productId)}*`, ''];
  if (r.rows.length === 0) lines.push('_Nenhuma movimentação registrada._');
  else {
    for (const h of r.rows) {
      const icons = {
        entry: '➕', exit: '➖', reserve: '⏳', cancel_reservation: '↩️',
        sale: '💰', delivery: '📬', deletion: '🗑️', credential_update: '✏️',
        cancel: '❌',
      };
      const ic = icons[h.operation_type] || '•';
      lines.push(
        `${ic} *${h.operation_type}* (${h.quantity}x)`,
        `👤 ${escMd(h.admin_name || '-')}  •  📅 ${fmtDate(h.created_at)}`,
        h.reason ? `📌 ${escMd(h.reason)}` : '',
        ``
      );
    }
  }
  const kb = [
    [{ text: '⬅️ Voltar ao Histórico', callback_data: A6_IDS.HIST_LIST }],
    [{ text: '🏠 Menu Estoque', callback_data: A6_IDS.MENU }],
  ];
  await sendOrEdit(bot, chatId, editMessageId, lines.filter(Boolean).join('\n'), { inline_keyboard: kb });
}

// ─── Estoque Baixo / Sem Estoque ──────────────────────────────────────────

async function showLowStock(bot, chatId, editMessageId) {
  const r = await getPool().query(`
    SELECT p.id, p.name, p.emoji,
      COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) AS available,
      COALESCE(t.low_stock_warn, 5) AS low_warn
    FROM m3_products p
    LEFT JOIN m6_thresholds t ON t.product_id = p.id
    WHERE p.deleted = FALSE AND p.active = TRUE
      AND COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) BETWEEN 1 AND COALESCE(t.low_stock_warn, 5)
    ORDER BY available ASC LIMIT 30
  `);
  const lines = ['⚠️ *PRODUTOS COM ESTOQUE BAIXO*', ''];
  const kb = [];
  if (r.rows.length === 0) lines.push('_Nenhum produto com estoque baixo._');
  else {
    for (const p of r.rows) {
      lines.push(`${p.emoji || '📦'} *${escMd(p.name)}* — ${p.available} un. (min ${p.low_warn})`);
      kb.push([{ text: `➕ Repor ${truncate(p.name, 25)}`, callback_data: A6_IDS.ADD_PROD + p.id }]);
    }
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

async function showOutOfStock(bot, chatId, editMessageId) {
  const r = await getPool().query(`
    SELECT p.id, p.name, p.emoji
    FROM m3_products p
    WHERE p.deleted = FALSE AND p.active = TRUE
      AND COALESCE((SELECT COUNT(*) FROM m6_stock_units u WHERE u.product_id = p.id AND u.status = 'available'), 0) = 0
    ORDER BY p.name ASC LIMIT 30
  `);
  const lines = ['🔴 *PRODUTOS SEM ESTOQUE*', ''];
  const kb = [];
  if (r.rows.length === 0) lines.push('_Nenhum produto sem estoque._');
  else {
    for (const p of r.rows) {
      lines.push(`${p.emoji || '📦'} *${escMd(p.name)}*`);
      kb.push([{ text: `➕ Adicionar ${truncate(p.name, 25)}`, callback_data: A6_IDS.ADD_PROD + p.id }]);
    }
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ─── Limites e Alertas ────────────────────────────────────────────────────

async function showThresholds(bot, chatId, editMessageId) {
  const products = await listProducts(20);
  const kb = products.map((p) => [{
    text: `⚙️ ${truncate(p.name, 30)}`,
    callback_data: A6_IDS.THRESH_EDIT + p.id,
  }]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId,
    '⚙️ *LIMITES E ALERTAS*\n\nSelecione o produto:',
    { inline_keyboard: kb }
  );
}

async function showThresholdEdit(bot, chatId, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) { await bot.sendMessage(chatId, '❌ Produto não encontrado.'); return; }
  const t = await getThreshold(productId);
  const lines = [
    '⚙️ *LIMITES E ALERTAS*',
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    '',
    `📉 Estoque mínimo: *${t.min_stock}*`,
    `⚠️ Alerta de estoque baixo: *${t.low_stock_warn}*`,
    '',
    `🔔 Notificar membros (M7): ${t.notify_members ? '✅' : '❌'}`,
    `📢 Notificar canal (M8): ${t.notify_channel ? '✅' : '❌'}`,
    `🔔 Alertas ativos: ${t.notify_restock ? '✅' : '❌'}`,
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [
        { text: '📉 Min', callback_data: `a6_th_min_${productId}` },
        { text: '⚠️ Baixo', callback_data: `a6_th_low_${productId}` },
      ],
      [
        { text: t.notify_members ? '🔕 Desativar membros' : '🔔 Ativar membros', callback_data: `a6_th_mem_${productId}` },
      ],
      [
        { text: t.notify_channel ? '🔕 Desativar canal' : '🔔 Ativar canal', callback_data: `a6_th_chan_${productId}` },
      ],
      [{ text: '⬅️ Voltar', callback_data: A6_IDS.THRESH_LIST }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, lines, kb);
}

// ─── Limpeza ──────────────────────────────────────────────────────────────

async function showCleanupList(bot, chatId, page, editMessageId) {
  const products = await listProducts(30);
  const kb = products.map((p) => [{
    text: `🧹 ${truncate(p.name, 30)} (${p.stock})`,
    callback_data: A6_IDS.CLEAN_PROD + p.id,
  }]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A6_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId,
    '🧹 *LIMPEZA DE ESTOQUE*\n\nSelecione o produto para limpar:',
    { inline_keyboard: kb }
  );
}

async function showCleanupConfirm(bot, chatId, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) { await bot.sendMessage(chatId, '❌ Produto não encontrado.'); return; }

  const availRes = await getPool().query(
    `SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE product_id = $1 AND status = 'available'`,
    [productId]
  );
  const reservRes = await getPool().query(
    `SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE product_id = $1 AND status = 'reserved'`,
    [productId]
  );
  const soldRes = await getPool().query(
    `SELECT COUNT(*)::int AS c FROM m6_stock_units WHERE product_id = $1 AND status IN ('sold','delivered')`,
    [productId]
  );

  const lines = [
    '🧹 *CONFIRMAR LIMPEZA DE ESTOQUE*',
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    `🆔 \`${productId}\``,
    '',
    `✅ Unidades disponíveis: *${availRes.rows[0].c}*`,
    `⏳ Unidades reservadas: *${reservRes.rows[0].c}*`,
    `💰 Unidades vendidas/entregues: *${soldRes.rows[0].c}*`,
    '',
    `⚠️ Serão excluídas apenas as *${availRes.rows[0].c}* unidades *disponíveis*.`,
    `Unidades reservadas, vendidas ou entregues permanecem intactas.`,
    '',
    'Confirmar limpeza?',
  ].join('\n');

  await sendOrEdit(bot, chatId, editMessageId, lines, {
    inline_keyboard: [
      [
        { text: '✅ Confirmar', callback_data: A6_IDS.CLEAN_OK + productId },
        { text: '❌ Cancelar', callback_data: A6_IDS.CLEAN_LIST + '0' },
      ],
    ],
  });
}

async function executeCleanup(productId, admin) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const del = await client.query(
      `DELETE FROM m6_stock_units WHERE product_id = $1 AND status = 'available' RETURNING id`,
      [productId]
    );
    await syncProductStock(productId, client);
    await logHistory({
      productId,
      operationType: 'deletion',
      quantity: del.rowCount,
      admin,
      reason: 'cleanup_available',
      client,
    });
    await client.query('COMMIT');
    return { ok: true, deleted: del.rowCount };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// HANDLER — CALLBACKS
// ═══════════════════════════════════════════════════════════════════════════

async function onCallback(bot, query, admin) {
  if (!query?.from?.id || !query?.message?.chat?.id) return false;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const telegramId = query.from.id;
  const data = query.data || '';

  try { await bot.answerCallbackQuery(query.id); } catch (e) { /* ignore */ }

  if (!admin01.hasPermission(admin, PERM)) {
    await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este módulo.');
    return true;
  }

  if (data === A6_IDS.MENU || data === 'adm_6') {
    await clearState(telegramId);
    await showMenu(bot, chatId, messageId);
    return true;
  }

  if (data === A6_IDS.DASH) {
    await showMenu(bot, chatId, messageId);
    return true;
  }

  if (data === A6_IDS.CANCEL || data === A6_IDS.IMPORT_CANCEL) {
    await clearState(telegramId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  // ─── Adicionar estoque
  if (data.startsWith(A6_IDS.ADD_LIST)) {
    const page = parseInt(data.slice(A6_IDS.ADD_LIST.length), 10) || 0;
    await showAddProductList(bot, chatId, page, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.ADD_PROD)) {
    const pid = data.slice(A6_IDS.ADD_PROD.length);
    await startAddWizard(bot, chatId, admin, pid, messageId);
    return true;
  }
  if (data === A6_IDS.IMPORT_CONFIRM) {
    const state = await getStateData(telegramId);
    if (!state || state.action !== 'add_units' || state.step !== 'confirm') {
      await bot.sendMessage(chatId, '⚠️ Nenhuma importação pendente.');
      return true;
    }
    const res = await addUnits(state.product_id, state.parsed, admin);
    await clearState(telegramId);
    if (!res.ok) {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
      return true;
    }
    await bot.sendMessage(
      chatId,
      `✅ *Importação concluída!*\n\n➕ Adicionadas: *${res.added}*\n⏭️ Ignoradas (duplicadas/inválidas): *${res.skipped}*`,
      { parse_mode: 'Markdown' }
    );
    await showMenu(bot, chatId);
    return true;
  }

  // ─── Visualizar estoque
  if (data === A6_IDS.UNITS_LIST) {
    await showUnitsList(bot, chatId, null, 0, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.UNITS_LIST)) {
    const pid = data.slice(A6_IDS.UNITS_LIST.length);
    await showUnitsList(bot, chatId, pid, 0, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.UNITS_FILTER)) {
    const rest = data.slice(A6_IDS.UNITS_FILTER.length);
    const idx = rest.lastIndexOf('_');
    const pid = rest.slice(0, idx);
    const page = parseInt(rest.slice(idx + 1), 10) || 0;
    await showUnitsList(bot, chatId, pid, page, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.UNIT_VIEW)) {
    const uid = data.slice(A6_IDS.UNIT_VIEW.length);
    await showUnitView(bot, chatId, uid, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.UNIT_EDIT)) {
    const uid = data.slice(A6_IDS.UNIT_EDIT.length);
    const u = await getUnit(uid);
    if (!u) { await bot.sendMessage(chatId, '❌ Unidade não encontrada.'); return true; }
    await setState(telegramId, { action: 'edit_unit', unit_id: uid, product_id: u.product_id });
    await sendOrEdit(bot, chatId, messageId,
      '✏️ *EDITAR CONTEÚDO DA UNIDADE*\n\n' +
      'Envie o novo conteúdo (uma linha). Pode ser:\n\n' +
      '• `email:senha`\n' +
      '• `login|senha`\n' +
      '• JSON: `{"key":"value"}`\n\n' +
      'Digite /cancelar para abortar.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A6_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A6_IDS.UNIT_DEL)) {
    const uid = data.slice(A6_IDS.UNIT_DEL.length);
    const u = await getUnit(uid);
    if (!u) { await bot.sendMessage(chatId, '❌ Unidade não encontrada.'); return true; }
    await sendOrEdit(bot, chatId, messageId,
      `🗑️ *Confirmar exclusão da unidade?*\n\n🆔 \`${uid}\``,
      {
        inline_keyboard: [
          [
            { text: '✅ Excluir', callback_data: A6_IDS.UNIT_DELOK + uid },
            { text: '❌ Cancelar', callback_data: A6_IDS.UNIT_VIEW + uid },
          ],
        ],
      }
    );
    return true;
  }
  if (data.startsWith(A6_IDS.UNIT_DELOK)) {
    const uid = data.slice(A6_IDS.UNIT_DELOK.length);
    const u = await getUnit(uid);
    const res = await deleteUnit(uid, admin);
    if (res.ok) {
      await bot.sendMessage(chatId, '✅ Unidade excluída.');
      if (u) await showUnitsList(bot, chatId, u.product_id, 0, null);
      else await showMenu(bot, chatId);
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    return true;
  }

  // ─── Reservas
  if (data === A6_IDS.RESERV_LIST) {
    await showReservationsList(bot, chatId, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.RESERV_VIEW)) {
    const uid = data.slice(A6_IDS.RESERV_VIEW.length);
    await showUnitView(bot, chatId, uid, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.RESERV_CANCEL)) {
    const uid = data.slice(A6_IDS.RESERV_CANCEL.length);
    const res = await releaseReservation(uid, 'manual', admin);
    if (res.ok) {
      await bot.sendMessage(chatId, '✅ Reserva cancelada. Unidade voltou ao estoque disponível.');
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showReservationsList(bot, chatId, null);
    return true;
  }

  // ─── Vendidos
  if (data === A6_IDS.SOLD_LIST) {
    await showSoldList(bot, chatId, messageId);
    return true;
  }

  // ─── Histórico
  if (data === A6_IDS.HIST_LIST) {
    await showHistoryList(bot, chatId, null, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.HIST_PROD)) {
    const pid = data.slice(A6_IDS.HIST_PROD.length);
    await showHistoryList(bot, chatId, pid, messageId);
    return true;
  }

  // ─── Low/Out
  if (data === A6_IDS.LOW_LIST) {
    await showLowStock(bot, chatId, messageId);
    return true;
  }
  if (data === A6_IDS.OUT_LIST) {
    await showOutOfStock(bot, chatId, messageId);
    return true;
  }

  // ─── Thresholds
  if (data === A6_IDS.THRESH_LIST) {
    await showThresholds(bot, chatId, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.THRESH_EDIT)) {
    const pid = data.slice(A6_IDS.THRESH_EDIT.length);
    await showThresholdEdit(bot, chatId, pid, messageId);
    return true;
  }
  if (data.startsWith('a6_th_')) {
    const rest = data.slice('a6_th_'.length);
    const idx = rest.indexOf('_');
    const action = rest.slice(0, idx);
    const pid = rest.slice(idx + 1);
    if (action === 'mem') {
      const t = await getThreshold(pid);
      await setThreshold(pid, { notify_members: !t.notify_members });
      await showThresholdEdit(bot, chatId, pid, messageId);
      return true;
    }
    if (action === 'chan') {
      const t = await getThreshold(pid);
      await setThreshold(pid, { notify_channel: !t.notify_channel });
      await showThresholdEdit(bot, chatId, pid, messageId);
      return true;
    }
    if (action === 'min' || action === 'low') {
      await setState(telegramId, { action: 'edit_threshold', field: action, product_id: pid });
      await sendOrEdit(bot, chatId, messageId,
        `✏️ Envie o novo valor para *${action === 'min' ? 'estoque mínimo' : 'alerta de estoque baixo'}*.`,
        { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A6_IDS.CANCEL }]] }
      );
      return true;
    }
  }

  // ─── Limpeza
  if (data.startsWith(A6_IDS.CLEAN_LIST)) {
    const page = parseInt(data.slice(A6_IDS.CLEAN_LIST.length), 10) || 0;
    await showCleanupList(bot, chatId, page, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.CLEAN_PROD)) {
    const pid = data.slice(A6_IDS.CLEAN_PROD.length);
    await showCleanupConfirm(bot, chatId, pid, messageId);
    return true;
  }
  if (data.startsWith(A6_IDS.CLEAN_OK)) {
    const pid = data.slice(A6_IDS.CLEAN_OK.length);
    const res = await executeCleanup(pid, admin);
    if (res.ok) {
      await bot.sendMessage(chatId, `✅ Limpeza executada. Unidades excluídas: *${res.deleted}*`, { parse_mode: 'Markdown' });
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showMenu(bot, chatId);
    return true;
  }

  // ─── Reconciliação
  if (data === A6_IDS.RECONCILE) {
    await bot.sendMessage(chatId, '🔄 Executando reconciliação...');
    const res = await reconcileAll({ autoConsume: true, admin });
    await bot.sendMessage(
      chatId,
      `✅ *Reconciliação concluída*\n\n` +
      `🔄 Produtos sincronizados: *${res.syncedProducts}*\n` +
      `💰 Compras consumidas automaticamente: *${res.consumed}*\n` +
      `${res.failed.length > 0 ? `⚠️ Falhas: *${res.failed.length}*` : ''}`,
      { parse_mode: 'Markdown' }
    );
    await showMenu(bot, chatId);
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// HANDLER — MENSAGENS DE TEXTO
// ═══════════════════════════════════════════════════════════════════════════

async function onMessage(bot, msg, admin) {
  if (!msg?.chat?.id || !msg.from?.id) return false;
  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = (msg.text || '').trim();
  if (!text) return false;

  if (!admin01.hasPermission(admin, PERM)) return false;

  const state = await getStateData(telegramId);
  if (!state || !state.action) return false;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(telegramId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  if (state.action === 'add_units') {
    return await handleAddUnitsText(bot, chatId, admin, text);
  }

  if (state.action === 'edit_unit') {
    const parsed = parseCredentialLine(text);
    if (!parsed) {
      await bot.sendMessage(chatId, '⚠️ Formato inválido.');
      return true;
    }
    const res = await updateUnitContent(state.unit_id, parsed.content, parsed.notes, admin);
    await clearState(telegramId);
    if (res.ok) {
      await bot.sendMessage(chatId, '✅ Unidade atualizada.');
      await showUnitView(bot, chatId, state.unit_id);
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    return true;
  }

  if (state.action === 'edit_threshold') {
    const n = parsePositiveIntOrZero(text);
    if (n === null) {
      await bot.sendMessage(chatId, '⚠️ Valor inválido.');
      return true;
    }
    const patch = state.field === 'min' ? { min_stock: n } : { low_stock_warn: n };
    await setThreshold(state.product_id, patch);
    await clearState(telegramId);
    await bot.sendMessage(chatId, '✅ Limite atualizado.');
    await showThresholdEdit(bot, chatId, state.product_id);
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// CICLO DE VIDA
// ═══════════════════════════════════════════════════════════════════════════

let _initialized = false;
let _expiryInterval = null;

async function init() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
  if (!_expiryInterval) {
    _expiryInterval = setInterval(() => {
      processExpiredReservations().catch((err) =>
        console.error('[ADMIN6] processExpiredReservations:', err.message)
      );
    }, 2 * 60 * 1000);
  }
  console.log('[ADMIN6] Módulo 6 (Estoque) inicializado.');
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

module.exports = {
  A6_IDS,
  init,
  onCallback,
  onMessage,
  setSockProvider,

  // Unidades
  addUnits,
  listUnits,
  getUnit,
  updateUnitContent,
  deleteUnit,

  // Reserva
  reserveUnit,
  releaseReservation,
  processExpiredReservations,

  // Venda/entrega
  markUnitSold,
  markUnitDelivered,
  cancelUnit,
  consumeUnitForPurchase,

  // Reconcile
  reconcileAll,
  syncProductStock,

  // Thresholds
  getThreshold,
  setThreshold,

  // Dashboard
  getDashboard,

  // Notificações
  notifyRestock,

  // Utils
  fmtBRL,
  fmtDate,
  escMd,
  parseCredentialLine,
};

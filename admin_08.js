'use strict';

// ============================================================================
// MÓDULO 8 — PAINEL ADMINISTRADOR — AFILIADOS E COMISSÕES
// Dependências: pg, crypto, admin_01.js, admin_02.js
// Integração: users (referrer, commission_percent, bonus_balance),
//             m5_commissions, m5_conversions, financial_history
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
const admin01 = require('./admin_01');
const admin02 = require('./admin_02');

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
    ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_active BOOLEAN DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_blocked BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_blocked_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_block_reason TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_created_at TIMESTAMPTZ;

    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'earned';
    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ;
    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS payout_id TEXT;
    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
    ALTER TABLE m5_commissions ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

    CREATE INDEX IF NOT EXISTS idx_m5_comm_status ON m5_commissions(status);
    CREATE INDEX IF NOT EXISTS idx_m5_comm_created ON m5_commissions(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_m5_comm_payout ON m5_commissions(payout_id);

    CREATE TABLE IF NOT EXISTS a8_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS a8_payouts (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      commission_ids JSONB DEFAULT '[]'::jsonb,
      method TEXT DEFAULT 'manual',
      status TEXT DEFAULT 'pending',
      admin_tg_id BIGINT,
      admin_name TEXT,
      proof TEXT,
      notes TEXT,
      paid_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
      cancel_reason TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a8_payouts_jid ON a8_payouts(jid);
    CREATE INDEX IF NOT EXISTS idx_a8_payouts_status ON a8_payouts(status);

    CREATE TABLE IF NOT EXISTS a8_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      admin_name TEXT,
      operation TEXT NOT NULL,
      item_id TEXT,
      item_type TEXT,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a8_hist_created ON a8_history(created_at DESC);
  `);
}

// ═══════════════════════════════════════════════════════════════════════════
// IDENTIFICADORES
// ═══════════════════════════════════════════════════════════════════════════

const A8_IDS = {
  MENU: 'adm_8',
  DASH: 'a8_dash',
  AFF_LIST: 'a8_al_',
  AFF_VIEW: 'a8_av_',
  AFF_SEARCH: 'a8_as',
  AFF_TOGGLE: 'a8_at_',
  AFF_BLOCK: 'a8_ab_',
  AFF_UNBLOCK: 'a8_au_',
  COMM_LIST: 'a8_cl_',
  COMM_VIEW: 'a8_cv_',
  COMM_CANCEL: 'a8_cc_',
  COMM_CANCEL_OK: 'a8_ccok_',
  COMM_RELEASE: 'a8_crel',
  REF_LIST: 'a8_rl_',
  REF_VIEW: 'a8_rv_',
  CFG_SHOW: 'a8_cfg',
  CFG_EDIT: 'a8_cfg_',
  CFG_TOGGLE: 'a8_cfgt_',
  PAYOUT_START: 'a8_po_',
  PAYOUT_LIST: 'a8_pol_',
  PAYOUT_VIEW: 'a8_pov_',
  PAYOUT_PAID: 'a8_pop_',
  PAYOUT_CANCEL: 'a8_poc_',
  ADJ_ADD: 'a8_ad_',
  ADJ_REM: 'a8_ar_',
  ADJ_HIST: 'a8_ah',
  RANK_LIST: 'a8_rk_',
  CONFIRM: 'a8_ok',
  CANCEL: 'a8_no',
  SKIP: 'a8_skip',
};

const PERM = 'affiliates';
const PAGE_SIZE = 8;

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG PADRÃO
// ═══════════════════════════════════════════════════════════════════════════

const A8_DEFAULT_CONFIG = {
  program_enabled: true,
  default_commission_percent: 10,
  commission_by_sale: true,
  commission_by_pix: false,
  commission_by_product: {},
  commission_by_category: {},
  min_payout: 50,
  release_days: 0,
  eligibility: {
    require_active: true,
    require_purchase: false,
    min_purchases: 0,
  },
};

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

function bareNumber(jid) {
  if (!jid) return '';
  const m = String(jid).match(/^(\d+)/);
  return m ? m[1] : '';
}

function parsePrice(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\s/g, '').replace(/[Rr]\$/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function genId(prefix = 'a8') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// AUDITORIA
// ═══════════════════════════════════════════════════════════════════════════

async function logAction(admin, operation, itemType = null, itemId = null, details = {}) {
  try {
    await getPool().query(
      `INSERT INTO a8_history (telegram_id, admin_name, operation, item_type, item_id, details)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [admin?.telegram_id || null, admin?.name || 'Admin', operation, itemType, itemId, JSON.stringify(details)]
    );
  } catch (err) {
    console.error('[ADMIN8] logAction:', err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════

let _cfgCache = null;
let _cfgCacheTime = 0;
const CFG_TTL = 30000;

async function loadConfig() {
  const now = Date.now();
  if (_cfgCache && now - _cfgCacheTime < CFG_TTL) return _cfgCache;

  let dbCfg = null;
  try {
    const r = await getPool().query('SELECT value FROM a8_configs WHERE key = $1', ['root']);
    dbCfg = r.rows[0]?.value || null;
  } catch { /* ignore */ }

  const merged = JSON.parse(JSON.stringify(A8_DEFAULT_CONFIG));
  if (dbCfg && typeof dbCfg === 'object') {
    for (const k of Object.keys(dbCfg)) {
      if (k === 'eligibility' && typeof dbCfg[k] === 'object') {
        merged.eligibility = { ...merged.eligibility, ...dbCfg[k] };
      } else {
        merged[k] = dbCfg[k];
      }
    }
  }
  _cfgCache = merged;
  _cfgCacheTime = now;
  return merged;
}

async function saveConfig(patch, admin) {
  const cur = await loadConfig();
  const merged = { ...cur, ...patch };
  await getPool().query(
    `INSERT INTO a8_configs (key, value, updated_at) VALUES ('root', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(merged)]
  );
  _cfgCache = null;
  _cfgCacheTime = 0;
  await logAction(admin, 'config_edit', 'config', null, patch);
  return merged;
}

// ═══════════════════════════════════════════════════════════════════════════
// ESTADO (via admin_01)
// ═══════════════════════════════════════════════════════════════════════════

async function setState(tgId, data) { await admin01.setAdminState(tgId, 8, data); }
async function clearState(tgId) { await admin01.clearAdminState(tgId); }
async function getState(tgId) {
  const st = await admin01.getAdminState(tgId);
  if (!st || st.module !== 8) return null;
  return st.data || {};
}

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════════════════════════════════════

async function getDashboard() {
  const db = getPool();
  const q = [
    db.query(`SELECT COUNT(DISTINCT referrer)::int AS c FROM users WHERE referrer IS NOT NULL`),
    db.query(`SELECT COUNT(DISTINCT u.referrer)::int AS c FROM users u JOIN users a ON a.jid = u.referrer WHERE u.referrer IS NOT NULL AND COALESCE(a.affiliate_blocked, FALSE) = FALSE AND COALESCE(a.affiliate_active, TRUE) = TRUE`),
    db.query(`SELECT COUNT(DISTINCT u.referrer)::int AS c FROM users u JOIN users a ON a.jid = u.referrer WHERE u.referrer IS NOT NULL AND (COALESCE(a.affiliate_blocked, FALSE) = TRUE OR COALESCE(a.affiliate_active, TRUE) = FALSE)`),
    db.query(`SELECT COUNT(*)::int AS c FROM users WHERE referrer IS NOT NULL`),
    db.query(`SELECT COUNT(*)::int AS c, COALESCE(SUM(sale_amount),0)::numeric AS t FROM m5_commissions`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m5_commissions`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m5_commissions WHERE COALESCE(status,'earned') = 'earned'`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m5_commissions WHERE status = 'released'`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m5_commissions WHERE status = 'paid'`),
    db.query(`SELECT indicador_jid, SUM(amount)::numeric AS t FROM m5_commissions GROUP BY indicador_jid ORDER BY t DESC LIMIT 1`),
  ];
  const [total, active, inactive, refs, commCount, totalComm, pending, released, paid, best] = await Promise.all(q);

  return {
    totalAffiliates: total.rows[0].c,
    activeAffiliates: active.rows[0].c,
    inactiveAffiliates: inactive.rows[0].c,
    totalReferrals: refs.rows[0].c,
    totalSales: commCount.rows[0].c,
    totalSalesValue: Number(commCount.rows[0].t),
    totalCommissions: Number(totalComm.rows[0].t),
    pendingCommissions: Number(pending.rows[0].t),
    releasedCommissions: Number(released.rows[0].t),
    paidCommissions: Number(paid.rows[0].t),
    bestAffiliate: best.rows[0] ? { jid: best.rows[0].indicador_jid, total: Number(best.rows[0].t) } : null,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// AFILIADOS
// ═══════════════════════════════════════════════════════════════════════════

async function listAffiliates({ page = 0, filter = 'all', search = null } = {}) {
  const db = getPool();
  const where = ['u.referrer IS NOT NULL'];
  const params = [];
  let i = 1;

  if (filter === 'active') {
    where.push(`COALESCE(a.affiliate_blocked, FALSE) = FALSE AND COALESCE(a.affiliate_active, TRUE) = TRUE`);
  } else if (filter === 'inactive') {
    where.push(`(COALESCE(a.affiliate_blocked, FALSE) = TRUE OR COALESCE(a.affiliate_active, TRUE) = FALSE)`);
  }

  if (search) {
    where.push(`(u.referrer ILIKE $${i} OR a.push_name ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }

  const wSql = where.join(' AND ');
  const baseFrom = `
    FROM (
      SELECT referrer, COUNT(*)::int AS referrals FROM users WHERE referrer IS NOT NULL GROUP BY referrer
    ) u
    JOIN users a ON a.jid = u.referrer
  `;

  const totalRes = await db.query(`SELECT COUNT(*)::int AS c ${baseFrom} WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;

  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT u.referrer, u.referrals, a.push_name, a.bonus_balance,
            a.affiliate_active, a.affiliate_blocked, a.commission_percent,
            COALESCE((SELECT SUM(amount) FROM m5_commissions WHERE indicador_jid = u.referrer), 0)::numeric AS total_commission
     ${baseFrom}
     WHERE ${wSql}
     ORDER BY u.referrals DESC, a.push_name ASC
     LIMIT $${i} OFFSET $${i + 1}`,
    params
  );

  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

async function getAffiliate(jid) {
  const r = await getPool().query(
    `SELECT jid, push_name, bonus_balance, balance, commission_percent,
            affiliate_active, affiliate_blocked, affiliate_blocked_at, affiliate_blocked_reason,
            referrer, access_granted, banned, created_at
     FROM users WHERE jid = $1`,
    [jid]
  );
  return r.rows[0] || null;
}

async function getAffiliateFullProfile(jid) {
  const db = getPool();
  const aff = await getAffiliate(jid);
  if (!aff) return null;

  const referralsRes = await db.query(
    `SELECT jid, push_name, created_at FROM users WHERE referrer = $1 ORDER BY created_at DESC`,
    [jid]
  );

  const commsRes = await db.query(
    `SELECT * FROM m5_commissions WHERE indicador_jid = $1 ORDER BY created_at DESC LIMIT 20`,
    [jid]
  );

  const payoutsRes = await db.query(
    `SELECT * FROM a8_payouts WHERE jid = $1 ORDER BY created_at DESC LIMIT 10`,
    [jid]
  );

  const totalsRes = await db.query(
    `SELECT
       COUNT(*)::int AS c,
       COALESCE(SUM(sale_amount),0)::numeric AS sales_total,
       COALESCE(SUM(amount),0)::numeric AS comm_total
     FROM m5_commissions WHERE indicador_jid = $1`,
    [jid]
  );

  const conversionsRes = await db.query(
    `SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m5_conversions WHERE jid = $1`,
    [jid]
  );

  return {
    affiliate: aff,
    referrals: referralsRes.rows,
    commissions: commsRes.rows,
    payouts: payoutsRes.rows,
    totals: {
      commissionsCount: totalsRes.rows[0].c,
      salesTotal: Number(totalsRes.rows[0].sales_total),
      commissionTotal: Number(totalsRes.rows[0].comm_total),
      convertedTotal: Number(conversionsRes.rows[0].t),
    },
  };
}

async function toggleAffiliateActive(jid, admin) {
  const aff = await getAffiliate(jid);
  if (!aff) return { ok: false, error: 'not_found' };
  const newVal = !aff.affiliate_active;
  await getPool().query(
    `UPDATE users SET affiliate_active = $1, updated_at = NOW() WHERE jid = $2`,
    [newVal, jid]
  );
  await logAction(admin, 'affiliate_toggle_active', 'affiliate', jid, { newVal });
  return { ok: true, active: newVal };
}

async function blockAffiliate(jid, admin, reason = null) {
  const aff = await getAffiliate(jid);
  if (!aff) return { ok: false, error: 'not_found' };
  await getPool().query(
    `UPDATE users SET affiliate_blocked = TRUE, affiliate_blocked_at = NOW(),
     affiliate_block_reason = $2, updated_at = NOW() WHERE jid = $1`,
    [jid, reason]
  );
  await logAction(admin, 'affiliate_block', 'affiliate', jid, { reason });
  return { ok: true };
}

async function unblockAffiliate(jid, admin) {
  const aff = await getAffiliate(jid);
  if (!aff) return { ok: false, error: 'not_found' };
  await getPool().query(
    `UPDATE users SET affiliate_blocked = FALSE, affiliate_blocked_at = NULL,
     affiliate_block_reason = NULL, updated_at = NOW() WHERE jid = $1`,
    [jid]
  );
  await logAction(admin, 'affiliate_unblock', 'affiliate', jid, {});
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════════════════
// COMISSÕES
// ═══════════════════════════════════════════════════════════════════════════

async function listCommissions({ page = 0, filter = 'all', search = null } = {}) {
  const db = getPool();
  const where = ['1=1'];
  const params = [];
  let i = 1;

  if (filter === 'earned') where.push(`COALESCE(status,'earned') = 'earned'`);
  else if (filter === 'released') where.push(`status = 'released'`);
  else if (filter === 'paid') where.push(`status = 'paid'`);
  else if (filter === 'cancelled') where.push(`status = 'cancelled'`);

  if (search) {
    where.push(`(id ILIKE $${i} OR indicador_jid ILIKE $${i} OR indicado_jid ILIKE $${i} OR operation_id ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }

  const wSql = where.join(' AND ');
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM m5_commissions WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;

  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT * FROM m5_commissions WHERE ${wSql}
     ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
    params
  );

  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

async function getCommission(id) {
  const r = await getPool().query('SELECT * FROM m5_commissions WHERE id = $1', [id]);
  return r.rows[0] || null;
}

/**
 * Libera comissões elegíveis (status='earned' → 'released') conforme
 * `release_days` da config.
 */
async function releaseEligibleCommissions(admin = null) {
  const cfg = await loadConfig();
  const days = Number(cfg.release_days || 0);
  const db = getPool();

  const res = await db.query(
    `UPDATE m5_commissions
     SET status = 'released', released_at = NOW()
     WHERE COALESCE(status,'earned') = 'earned'
       AND created_at <= NOW() - ($1 || ' days')::interval
     RETURNING id`,
    [String(days)]
  );

  if (res.rowCount > 0) {
    await logAction(admin, 'release_commissions', 'bulk', null, { count: res.rowCount });
  }
  return { released: res.rowCount, days };
}

async function cancelCommission(id, reason, admin) {
  const db = getPool();
  const comm = await getCommission(id);
  if (!comm) return { ok: false, error: 'not_found' };
  if (comm.status === 'paid') return { ok: false, error: 'already_paid' };
  if (comm.status === 'cancelled') return { ok: false, error: 'already_cancelled' };

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Debita do bonus_balance do indicador
    const uRes = await client.query(
      'SELECT bonus_balance FROM users WHERE jid = $1 FOR UPDATE',
      [comm.indicador_jid]
    );
    if (uRes.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'affiliate_not_found' }; }
    const bonusBefore = Number(uRes.rows[0].bonus_balance || 0);
    if (bonusBefore < Number(comm.amount)) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'insufficient_bonus' };
    }
    const bonusAfter = bonusBefore - Number(comm.amount);

    await client.query(
      'UPDATE users SET bonus_balance = $1, updated_at = NOW() WHERE jid = $2',
      [bonusAfter, comm.indicador_jid]
    );
    await client.query(
      `UPDATE m5_commissions
       SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $2
       WHERE id = $1`,
      [id, reason]
    );
    await client.query(
      `INSERT INTO financial_history
        (id, jid, operation_type, amount, bonus_before, bonus_after,
         reference_id, reference_type, description, metadata, created_at)
       VALUES ($1,$2,'commission_cancelled',$3,$4,$5,$6,'m5_commission',$7,$8::jsonb,NOW())`,
      [
        genId('fh'), comm.indicador_jid, -Number(comm.amount),
        bonusBefore, bonusAfter, id,
        `Comissão cancelada: ${reason || 'sem motivo'}`,
        JSON.stringify({ admin: admin?.name, admin_tg: admin?.telegram_id }),
      ]
    );

    await client.query('COMMIT');
    await logAction(admin, 'commission_cancel', 'commission', id, { reason });
    return { ok: true, bonus_before: bonusBefore, bonus_after: bonusAfter };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// INDICAÇÕES
// ═══════════════════════════════════════════════════════════════════════════

async function listReferrals({ page = 0, search = null } = {}) {
  const db = getPool();
  const where = ['referrer IS NOT NULL'];
  const params = [];
  let i = 1;

  if (search) {
    where.push(`(jid ILIKE $${i} OR push_name ILIKE $${i} OR referrer ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }

  const wSql = where.join(' AND ');
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM users WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;

  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT jid, push_name, referrer, created_at FROM users WHERE ${wSql}
     ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
    params
  );

  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

// ═══════════════════════════════════════════════════════════════════════════
// PAYOUTS (PAGAMENTO DE COMISSÃO)
// ═══════════════════════════════════════════════════════════════════════════

async function createPayout(jid, amount, admin, notes = null) {
  const db = getPool();
  const cfg = await loadConfig();

  if (amount < Number(cfg.min_payout || 0)) {
    return { ok: false, error: 'below_min_payout', min: Number(cfg.min_payout || 0) };
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Verifica usuário e bloqueio
    const uRes = await client.query(
      'SELECT bonus_balance, affiliate_blocked FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (uRes.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'user_not_found' }; }
    if (uRes.rows[0].affiliate_blocked) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'affiliate_blocked' };
    }

    const bonusBefore = Number(uRes.rows[0].bonus_balance || 0);
    if (bonusBefore < amount) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'insufficient_bonus', available: bonusBefore };
    }

    const payoutId = genId('payout');
    const bonusAfter = bonusBefore - amount;

    await client.query(
      'UPDATE users SET bonus_balance = $1, updated_at = NOW() WHERE jid = $2',
      [bonusAfter, jid]
    );
    await client.query(
      `INSERT INTO a8_payouts (id, jid, amount, method, status, admin_tg_id, admin_name, notes)
       VALUES ($1,$2,$3,'manual','pending',$4,$5,$6)`,
      [payoutId, jid, amount, admin.telegram_id, admin.name || 'Admin', notes]
    );
    await client.query(
      `INSERT INTO financial_history
        (id, jid, operation_type, amount, bonus_before, bonus_after,
         reference_id, reference_type, description, metadata, created_at)
       VALUES ($1,$2,'payout_pending',$3,$4,$5,$6,'a8_payout',$7,$8::jsonb,NOW())`,
      [
        genId('fh'), jid, -amount, bonusBefore, bonusAfter, payoutId,
        `Pagamento de comissão pendente${notes ? ': ' + notes : ''}`,
        JSON.stringify({ admin: admin.name, admin_tg: admin.telegram_id }),
      ]
    );

    await client.query('COMMIT');
    await logAction(admin, 'payout_create', 'payout', payoutId, { jid, amount, notes });
    return { ok: true, payoutId, amount, bonus_before: bonusBefore, bonus_after: bonusAfter };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function markPayoutPaid(payoutId, proof, admin) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query('SELECT * FROM a8_payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (pRes.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'not_found' }; }
    const p = pRes.rows[0];
    if (p.status === 'paid') { await client.query('ROLLBACK'); return { ok: false, error: 'already_paid' }; }
    if (p.status === 'cancelled') { await client.query('ROLLBACK'); return { ok: false, error: 'cancelled' }; }

    await client.query(
      `UPDATE a8_payouts SET status = 'paid', paid_at = NOW(), proof = $2, updated_at = NOW() WHERE id = $1`,
      [payoutId, proof || null]
    );
    await client.query('COMMIT');
    await logAction(admin, 'payout_paid', 'payout', payoutId, { proof });
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function cancelPayout(payoutId, reason, admin) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query('SELECT * FROM a8_payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (pRes.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'not_found' }; }
    const p = pRes.rows[0];
    if (p.status === 'paid') { await client.query('ROLLBACK'); return { ok: false, error: 'already_paid' }; }
    if (p.status === 'cancelled') { await client.query('ROLLBACK'); return { ok: false, error: 'already_cancelled' }; }

    // Devolve saldo ao bonus_balance
    const uRes = await client.query('SELECT bonus_balance FROM users WHERE jid = $1 FOR UPDATE', [p.jid]);
    if (uRes.rows.length === 0) { await client.query('ROLLBACK'); return { ok: false, error: 'user_not_found' }; }
    const bonusBefore = Number(uRes.rows[0].bonus_balance || 0);
    const bonusAfter = bonusBefore + Number(p.amount);

    await client.query(
      'UPDATE users SET bonus_balance = $1, updated_at = NOW() WHERE jid = $2',
      [bonusAfter, p.jid]
    );
    await client.query(
      `UPDATE a8_payouts SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $2, updated_at = NOW() WHERE id = $1`,
      [payoutId, reason || null]
    );
    await client.query(
      `INSERT INTO financial_history
        (id, jid, operation_type, amount, bonus_before, bonus_after,
         reference_id, reference_type, description, metadata, created_at)
       VALUES ($1,$2,'payout_cancelled',$3,$4,$5,$6,'a8_payout',$7,$8::jsonb,NOW())`,
      [
        genId('fh'), p.jid, Number(p.amount), bonusBefore, bonusAfter, payoutId,
        `Pagamento cancelado — estorno de comissão${reason ? ': ' + reason : ''}`,
        JSON.stringify({ admin: admin.name, admin_tg: admin.telegram_id }),
      ]
    );

    await client.query('COMMIT');
    await logAction(admin, 'payout_cancel', 'payout', payoutId, { reason });
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function listPayouts({ page = 0, filter = 'all' } = {}) {
  const db = getPool();
  const where = ['1=1'];
  const params = [];
  if (filter !== 'all') {
    params.push(filter);
    where.push(`status = $${params.length}`);
  }
  const wSql = where.join(' AND ');
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM a8_payouts WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;
  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT * FROM a8_payouts WHERE ${wSql} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

// ═══════════════════════════════════════════════════════════════════════════
// AJUSTES MANUAIS
// ═══════════════════════════════════════════════════════════════════════════

async function addCommissionManual(jid, amount, reason, admin) {
  const res = await admin02.adjustBonus(jid, amount, 'add', admin, reason || 'Ajuste manual de comissão');
  if (res.ok) await logAction(admin, 'commission_add_manual', 'affiliate', jid, { amount, reason });
  return res;
}

async function removeCommissionManual(jid, amount, reason, admin) {
  const res = await admin02.adjustBonus(jid, amount, 'remove', admin, reason || 'Remoção manual de comissão');
  if (res.ok) await logAction(admin, 'commission_remove_manual', 'affiliate', jid, { amount, reason });
  return res;
}

// ═══════════════════════════════════════════════════════════════════════════
// RANKING
// ═══════════════════════════════════════════════════════════════════════════

async function getRanking({ period = 'all', sort = 'commission', limit = 10 } = {}) {
  const db = getPool();
  let interval = '';
  if (period === 'day') interval = `AND created_at >= NOW() - interval '1 day'`;
  else if (period === 'week') interval = `AND created_at >= NOW() - interval '7 days'`;
  else if (period === 'month') interval = `AND created_at >= NOW() - interval '30 days'`;

  const orderBy = sort === 'count' ? 'c DESC'
    : sort === 'sales' ? 'total_sales DESC'
    : 'total_commission DESC';

  const r = await db.query(
    `SELECT indicador_jid,
            COUNT(*)::int AS c,
            COALESCE(SUM(sale_amount),0)::numeric AS total_sales,
            COALESCE(SUM(amount),0)::numeric AS total_commission
     FROM m5_commissions
     WHERE 1=1 ${interval}
     GROUP BY indicador_jid
     ORDER BY ${orderBy}
     LIMIT $1`,
    [limit]
  );

  const jids = r.rows.map((x) => x.indicador_jid);
  if (jids.length === 0) return [];

  const names = await db.query(
    'SELECT jid, push_name FROM users WHERE jid = ANY($1::text[])',
    [jids]
  );
  const nameMap = new Map(names.rows.map((u) => [u.jid, u.push_name]));

  return r.rows.map((row, idx) => ({
    position: idx + 1,
    jid: row.indicador_jid,
    name: nameMap.get(row.indicador_jid) || 'Sem nome',
    count: row.c,
    sales: Number(row.total_sales),
    commission: Number(row.total_commission),
  }));
}

// ═══════════════════════════════════════════════════════════════════════════
// TELAS TELEGRAM
// ═══════════════════════════════════════════════════════════════════════════

async function sendOrEdit(bot, chatId, editId, text, kb) {
  const opts = { parse_mode: 'Markdown', reply_markup: kb, disable_web_page_preview: true };
  if (editId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: editId, ...opts });
      return;
    } catch (err) {
      if (String(err.message || '').includes('message is not modified')) return;
    }
  }
  await bot.sendMessage(chatId, text, opts);
}

async function showMenu(bot, chatId, editId = null) {
  const d = await getDashboard();
  const cfg = await loadConfig();
  const lines = [
    '🤝 *AFILIADOS E COMISSÕES*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `🟢 Programa: ${cfg.program_enabled ? '✅ Ativo' : '❌ Desativado'}`,
    `📊 Percentual padrão: *${cfg.default_commission_percent}%*`,
    `💰 Mínimo para saque: *${fmtBRL(cfg.min_payout)}*`,
    `⏳ Liberação: *${cfg.release_days} dia(s)*`,
    '',
    '📈 *Dashboard*',
    `👥 Total afiliados: *${d.totalAffiliates}*`,
    `🟢 Ativos: *${d.activeAffiliates}*  |  🟡 Inativos: *${d.inactiveAffiliates}*`,
    `🔗 Indicações: *${d.totalReferrals}*`,
    `🛍️ Vendas por indicação: *${d.totalSales}* (${fmtBRL(d.totalSalesValue)})`,
    '',
    `💰 Comissões totais: *${fmtBRL(d.totalCommissions)}*`,
    `⏳ Pendentes: *${fmtBRL(d.pendingCommissions)}*`,
    `✅ Liberadas: *${fmtBRL(d.releasedCommissions)}*`,
    `📬 Pagas: *${fmtBRL(d.paidCommissions)}*`,
    '',
    d.bestAffiliate
      ? `🏆 Melhor afiliado: \`${bareNumber(d.bestAffiliate.jid)}\` — ${fmtBRL(d.bestAffiliate.total)}`
      : '🏆 Nenhum afiliado ainda',
    '',
    '━━━━━━━━━━━━━━━━━━',
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [{ text: '👥 Listar Afiliados', callback_data: A8_IDS.AFF_LIST + 'all_0' }],
      [
        { text: '🔎 Buscar Afiliado', callback_data: A8_IDS.AFF_SEARCH },
        { text: '📜 Indicações', callback_data: A8_IDS.REF_LIST + '0' },
      ],
      [
        { text: '💰 Comissões', callback_data: A8_IDS.COMM_LIST + 'all_0' },
        { text: '📬 Pagamentos', callback_data: A8_IDS.PAYOUT_LIST + 'all_0' },
      ],
      [{ text: '🏆 Ranking', callback_data: A8_IDS.RANK_LIST + 'all_commission' }],
      [{ text: '⚙️ Configurações', callback_data: A8_IDS.CFG_SHOW }],
      [{ text: '📜 Histórico Admin', callback_data: A8_IDS.ADJ_HIST }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, lines, kb);
}

// ─── Afiliados list ───────────────────────────────────────────────────────

async function showAffiliateList(bot, chatId, filter, page, editId) {
  const { rows, total, totalPages } = await listAffiliates({ filter, page });
  const label = { all: 'TODOS', active: 'ATIVOS', inactive: 'INATIVOS' }[filter] || 'TODOS';
  const lines = [`👥 *AFILIADOS — ${label}*`, '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  if (rows.length === 0) lines.push('_Nenhum afiliado encontrado._');
  else {
    for (const a of rows) {
      const blocked = a.affiliate_blocked ? '🚫' : '';
      const inactive = a.affiliate_active === false ? '🟡' : '🟢';
      lines.push(
        `${inactive}${blocked} *${escMd(a.push_name || 'Sem nome')}*`,
        `📱 ${bareNumber(a.referrer)}`,
        `👥 ${a.referrals} indicados  •  💰 ${fmtBRL(a.total_commission)}`,
        ''
      );
      kb.push([{
        text: `${inactive}${blocked} ${truncate(a.push_name || bareNumber(a.referrer), 30)}`,
        callback_data: A8_IDS.AFF_VIEW + bareNumber(a.referrer),
      }]);
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A8_IDS.AFF_LIST + filter + '_' + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A8_IDS.AFF_LIST + filter + '_' + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '✅ Ativos', callback_data: A8_IDS.AFF_LIST + 'active_0' },
    { text: '🟡 Inativos', callback_data: A8_IDS.AFF_LIST + 'inactive_0' },
  ]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }]);

  await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
}

async function showAffiliateView(bot, chatId, num, editId) {
  const jid = `${num}@s.whatsapp.net`;
  const profile = await getAffiliateFullProfile(jid);
  if (!profile) {
    await bot.sendMessage(chatId, '❌ Afiliado não encontrado.');
    return;
  }
  const { affiliate, referrals, totals } = profile;

  const lines = [
    '👤 *PERFIL DO AFILIADO*',
    '',
    `📝 Nome: *${escMd(affiliate.push_name || 'Sem nome')}*`,
    `📱 Número: ${num}`,
    `💰 Saldo: *${fmtBRL(affiliate.balance)}*`,
    `💎 Bônus/Comissão: *${fmtBRL(affiliate.bonus_balance)}*`,
    `📊 Percentual: *${affiliate.commission_percent}%*`,
    '',
    `🟢 Ativo: ${affiliate.affiliate_active ? '✅' : '❌'}`,
    `🚫 Bloqueado: ${affiliate.affiliate_blocked ? '✅ ' + fmtDate(affiliate.affiliate_blocked_at) : '❌'}`,
    affiliate.affiliate_blocked_reason ? `📌 Motivo: ${escMd(affiliate.affiliate_blocked_reason)}` : '',
    '',
    '📊 *Estatísticas*',
    `👥 Total de indicados: *${referrals.length}*`,
    `🛍️ Vendas geradas: *${totals.commissionsCount}*`,
    `💵 Faturamento gerado: *${fmtBRL(totals.salesTotal)}*`,
    `💰 Comissões acumuladas: *${fmtBRL(totals.commissionTotal)}*`,
    `🔄 Convertido para saldo: *${fmtBRL(totals.convertedTotal)}*`,
  ].filter(Boolean).join('\n');

  const kb = {
    inline_keyboard: [
      [
        { text: affiliate.affiliate_active ? '🟡 Desativar' : '🟢 Ativar', callback_data: A8_IDS.AFF_TOGGLE + num },
        { text: affiliate.affiliate_blocked ? '🔓 Desbloquear' : '🚫 Bloquear', callback_data: affiliate.affiliate_blocked ? A8_IDS.AFF_UNBLOCK + num : A8_IDS.AFF_BLOCK + num },
      ],
      [
        { text: '💰 Pagar Comissão', callback_data: A8_IDS.PAYOUT_START + num },
        { text: '📜 Histórico', callback_data: A8_IDS.COMM_LIST + 'all_0' },
      ],
      [
        { text: '➕ Adicionar Comissão', callback_data: A8_IDS.ADJ_ADD + num },
        { text: '➖ Remover Comissão', callback_data: A8_IDS.ADJ_REM + num },
      ],
      [{ text: '⬅️ Voltar', callback_data: A8_IDS.AFF_LIST + 'all_0' }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, lines, kb);
}

// ─── Comissões ────────────────────────────────────────────────────────────

async function showCommissionList(bot, chatId, filter, page, editId) {
  const { rows, total, totalPages } = await listCommissions({ filter, page });
  const label = { all: 'TODAS', earned: 'PENDENTES', released: 'LIBERADAS', paid: 'PAGAS', cancelled: 'CANCELADAS' }[filter] || 'TODAS';
  const lines = [`💰 *COMISSÕES — ${label}*`, '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  if (rows.length === 0) lines.push('_Nenhuma comissão encontrada._');
  else {
    for (const c of rows) {
      const ic = { earned: '⏳', released: '✅', paid: '📬', cancelled: '❌' }[c.status || 'earned'] || '•';
      lines.push(
        `${ic} *${fmtBRL(c.amount)}* (${c.percent}%) — \`${c.id}\``,
        `👤 Indicador: \`${bareNumber(c.indicador_jid)}\``,
        `👤 Indicado: \`${bareNumber(c.indicado_jid)}\``,
        `📝 ${escMd(c.operation_type)} — ${fmtBRL(c.sale_amount)}`,
        `📅 ${fmtDate(c.created_at)}`,
        ''
      );
      kb.push([{ text: `${ic} ${fmtBRL(c.amount)} — ${truncate(c.operation_type, 20)}`, callback_data: A8_IDS.COMM_VIEW + c.id }]);
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A8_IDS.COMM_LIST + filter + '_' + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A8_IDS.COMM_LIST + filter + '_' + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '⏳ Pendentes', callback_data: A8_IDS.COMM_LIST + 'earned_0' },
    { text: '✅ Liberadas', callback_data: A8_IDS.COMM_LIST + 'released_0' },
  ]);
  kb.push([
    { text: '📬 Pagas', callback_data: A8_IDS.COMM_LIST + 'paid_0' },
    { text: '❌ Canceladas', callback_data: A8_IDS.COMM_LIST + 'cancelled_0' },
  ]);
  kb.push([{ text: '🔄 Liberar Elegíveis', callback_data: A8_IDS.COMM_RELEASE }]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }]);

  await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
}

async function showCommissionView(bot, chatId, id, editId) {
  const c = await getCommission(id);
  if (!c) { await bot.sendMessage(chatId, '❌ Comissão não encontrada.'); return; }
  const stLbl = { earned: '⏳ Pendente', released: '✅ Liberada', paid: '📬 Paga', cancelled: '❌ Cancelada' }[c.status || 'earned'] || c.status;

  const lines = [
    '💰 *DETALHES DA COMISSÃO*',
    '',
    `🆔 \`${c.id}\``,
    `📌 Status: ${stLbl}`,
    '',
    `💵 Valor: *${fmtBRL(c.amount)}*`,
    `📊 Percentual: ${c.percent}%`,
    `💵 Venda: ${fmtBRL(c.sale_amount)}`,
    `📝 Operação: ${escMd(c.operation_type)}`,
    `🔗 Ref: \`${c.operation_id}\``,
    '',
    `👤 Indicador: \`${bareNumber(c.indicador_jid)}\``,
    `👤 Indicado: \`${bareNumber(c.indicado_jid)}\``,
    '',
    `📅 Criada: ${fmtDate(c.created_at)}`,
    c.released_at ? `✅ Liberada: ${fmtDate(c.released_at)}` : '',
    c.paid_at ? `📬 Paga: ${fmtDate(c.paid_at)}` : '',
    c.cancelled_at ? `❌ Cancelada: ${fmtDate(c.cancelled_at)}` : '',
    c.cancel_reason ? `📌 Motivo: ${escMd(c.cancel_reason)}` : '',
  ].filter(Boolean).join('\n');

  const kb = [];
  if (c.status === 'earned') {
    kb.push([{ text: '❌ Cancelar Comissão', callback_data: A8_IDS.COMM_CANCEL + c.id }]);
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.COMM_LIST + 'all_0' }]);
  await sendOrEdit(bot, chatId, editId, lines, { inline_keyboard: kb });
}

// ─── Indicações ───────────────────────────────────────────────────────────

async function showReferralList(bot, chatId, page, editId) {
  const { rows, total, totalPages } = await listReferrals({ page });
  const lines = ['📜 *INDICAÇÕES*', '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  if (rows.length === 0) lines.push('_Nenhuma indicação registrada._');
  else {
    for (const r of rows) {
      lines.push(
        `👤 Indicado: *${escMd(r.push_name || 'Sem nome')}* (\`${bareNumber(r.jid)}\`)`,
        `👥 Indicado por: \`${bareNumber(r.referrer)}\``,
        `📅 ${fmtDate(r.created_at)}`,
        ''
      );
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A8_IDS.REF_LIST + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A8_IDS.REF_LIST + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
}

// ─── Configurações ────────────────────────────────────────────────────────

async function showConfig(bot, chatId, editId) {
  const cfg = await loadConfig();
  const lines = [
    '⚙️ *CONFIGURAÇÕES DO PROGRAMA*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `🟢 Programa: *${cfg.program_enabled ? '✅ Ativo' : '❌ Desativado'}*`,
    `📊 Percentual padrão: *${cfg.default_commission_percent}%*`,
    `💰 Valor mínimo para saque: *${fmtBRL(cfg.min_payout)}*`,
    `⏳ Prazo de liberação: *${cfg.release_days} dia(s)*`,
    '',
    `🛍️ Comissão por venda: *${cfg.commission_by_sale ? '✅' : '❌'}*`,
    `💳 Comissão por PIX: *${cfg.commission_by_pix ? '✅' : '❌'}*`,
    '',
    '🎯 *Elegibilidade:*',
    `• Conta ativa: ${cfg.eligibility.require_active ? '✅' : '❌'}`,
    `• Exigir compra: ${cfg.eligibility.require_purchase ? '✅' : '❌'}`,
    `• Mínimo de compras: ${cfg.eligibility.min_purchases}`,
    '',
    '_⚠️ Percentual por produto/categoria ainda não é suportado pelo M5 (usa `commission_percent` por usuário)._',
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [{ text: cfg.program_enabled ? '🔕 Desativar Programa' : '🔔 Ativar Programa', callback_data: A8_IDS.CFG_TOGGLE + 'program_enabled' }],
      [
        { text: '📊 Percentual', callback_data: A8_IDS.CFG_EDIT + 'default_commission_percent' },
        { text: '💰 Mínimo Saque', callback_data: A8_IDS.CFG_EDIT + 'min_payout' },
      ],
      [
        { text: '⏳ Dias Liberação', callback_data: A8_IDS.CFG_EDIT + 'release_days' },
        { text: '🛍️ Comissão Venda', callback_data: A8_IDS.CFG_TOGGLE + 'commission_by_sale' },
      ],
      [{ text: '💳 Comissão PIX', callback_data: A8_IDS.CFG_TOGGLE + 'commission_by_pix' }],
      [{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, lines, kb);
}

// ─── Payouts ──────────────────────────────────────────────────────────────

async function showPayoutList(bot, chatId, filter, page, editId) {
  const { rows, total, totalPages } = await listPayouts({ filter, page });
  const label = { all: 'TODOS', pending: 'PENDENTES', paid: 'PAGOS', cancelled: 'CANCELADOS' }[filter] || 'TODOS';
  const lines = [`📬 *PAGAMENTOS DE COMISSÃO — ${label}*`, '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  if (rows.length === 0) lines.push('_Nenhum pagamento registrado._');
  else {
    for (const p of rows) {
      const ic = p.status === 'paid' ? '✅' : p.status === 'pending' ? '⏳' : '❌';
      lines.push(
        `${ic} *${fmtBRL(p.amount)}* — \`${p.id}\``,
        `👤 \`${bareNumber(p.jid)}\`  •  📅 ${fmtDate(p.created_at)}`,
        ''
      );
      kb.push([{ text: `${ic} ${fmtBRL(p.amount)} — ${truncate(p.jid, 20)}`, callback_data: A8_IDS.PAYOUT_VIEW + p.id }]);
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A8_IDS.PAYOUT_LIST + filter + '_' + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A8_IDS.PAYOUT_LIST + filter + '_' + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '⏳ Pendentes', callback_data: A8_IDS.PAYOUT_LIST + 'pending_0' },
    { text: '✅ Pagos', callback_data: A8_IDS.PAYOUT_LIST + 'paid_0' },
  ]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
}

async function showPayoutView(bot, chatId, payoutId, editId) {
  const r = await getPool().query('SELECT * FROM a8_payouts WHERE id = $1', [payoutId]);
  if (r.rows.length === 0) { await bot.sendMessage(chatId, '❌ Pagamento não encontrado.'); return; }
  const p = r.rows[0];
  const stLbl = { pending: '⏳ Pendente', paid: '✅ Pago', cancelled: '❌ Cancelado' }[p.status] || p.status;

  const lines = [
    '📬 *DETALHES DO PAGAMENTO*',
    '',
    `🆔 \`${p.id}\``,
    `📌 Status: ${stLbl}`,
    '',
    `👤 Afiliado: \`${bareNumber(p.jid)}\``,
    `💵 Valor: *${fmtBRL(p.amount)}*`,
    `💳 Método: ${p.method}`,
    '',
    `👨‍💼 Admin: ${escMd(p.admin_name || '-')}`,
    `📅 Criado: ${fmtDate(p.created_at)}`,
    p.paid_at ? `✅ Pago: ${fmtDate(p.paid_at)}` : '',
    p.proof ? `📎 Comprovante: \`${truncate(p.proof, 60)}\`` : '',
    p.notes ? `📌 Notas: ${escMd(p.notes)}` : '',
    p.cancelled_at ? `❌ Cancelado: ${fmtDate(p.cancelled_at)}` : '',
    p.cancel_reason ? `📌 Motivo: ${escMd(p.cancel_reason)}` : '',
  ].filter(Boolean).join('\n');

  const kb = [];
  if (p.status === 'pending') {
    kb.push([{ text: '✅ Marcar como Pago', callback_data: A8_IDS.PAYOUT_PAID + p.id }]);
    kb.push([{ text: '❌ Cancelar', callback_data: A8_IDS.PAYOUT_CANCEL + p.id }]);
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A8_IDS.PAYOUT_LIST + 'all_0' }]);
  await sendOrEdit(bot, chatId, editId, lines, { inline_keyboard: kb });
}

// ─── Ranking ──────────────────────────────────────────────────────────────

async function showRanking(bot, chatId, period, sort, editId) {
  const ranking = await getRanking({ period, sort });
  const periodLbl = { day: 'HOJE', week: 'SEMANA', month: 'MÊS', all: 'GERAL' }[period] || 'GERAL';
  const sortLbl = { commission: 'COMISSÃO', count: 'INDICAÇÕES', sales: 'FATURAMENTO' }[sort] || 'COMISSÃO';
  const lines = [`🏆 *RANKING — ${periodLbl} (${sortLbl})*`, ''];
  if (ranking.length === 0) lines.push('_Sem dados._');
  else {
    for (const r of ranking) {
      const medal = r.position === 1 ? '🥇' : r.position === 2 ? '🥈' : r.position === 3 ? '🥉' : `${r.position}º`;
      lines.push(
        `${medal} *${escMd(r.name)}*`,
        `   👥 ${r.count}  •  🛍️ ${fmtBRL(r.sales)}  •  💰 ${fmtBRL(r.commission)}`,
        ''
      );
    }
  }
  const kb = {
    inline_keyboard: [
      [
        { text: '📅 Hoje', callback_data: A8_IDS.RANK_LIST + 'day_' + sort },
        { text: '📅 Semana', callback_data: A8_IDS.RANK_LIST + 'week_' + sort },
        { text: '📅 Mês', callback_data: A8_IDS.RANK_LIST + 'month_' + sort },
        { text: '📅 Geral', callback_data: A8_IDS.RANK_LIST + 'all_' + sort },
      ],
      [
        { text: '👥 Indicações', callback_data: A8_IDS.RANK_LIST + period + '_count' },
        { text: '💰 Comissão', callback_data: A8_IDS.RANK_LIST + period + '_commission' },
        { text: '💵 Vendas', callback_data: A8_IDS.RANK_LIST + period + '_sales' },
      ],
      [{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, lines.join('\n'), kb);
}

// ─── Histórico ────────────────────────────────────────────────────────────

async function showAdminHistory(bot, chatId, editId) {
  const r = await getPool().query(
    'SELECT * FROM a8_history ORDER BY created_at DESC LIMIT 30'
  );
  const lines = ['📜 *HISTÓRICO DE AÇÕES ADMINISTRATIVAS*', ''];
  if (r.rows.length === 0) lines.push('_Nenhuma ação registrada._');
  else {
    for (const h of r.rows) {
      lines.push(
        `⚙️ ${h.operation} — ${escMd(h.admin_name || 'Admin')}`,
        `   📅 ${fmtDate(h.created_at)}${h.item_id ? ` — \`${h.item_id}\`` : ''}`,
        ''
      );
    }
  }
  await sendOrEdit(bot, chatId, editId, lines.join('\n'), {
    inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A8_IDS.MENU }]],
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// HANDLER — CALLBACKS
// ═══════════════════════════════════════════════════════════════════════════

async function onCallback(bot, query, admin) {
  if (!query?.from?.id || !query?.message?.chat?.id) return false;
  const chatId = query.message.chat.id;
  const editId = query.message.message_id;
  const tgId = query.from.id;
  const data = query.data || '';

  try { await bot.answerCallbackQuery(query.id); } catch { /* ignore */ }

  if (!admin01.hasPermission(admin, PERM)) {
    await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este módulo.');
    return true;
  }

  if (data === A8_IDS.MENU || data === 'adm_8') {
    await clearState(tgId);
    await showMenu(bot, chatId, editId);
    return true;
  }

  if (data === A8_IDS.CANCEL) {
    await clearState(tgId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  // Afiliados
  if (data.startsWith(A8_IDS.AFF_LIST)) {
    const rest = data.slice(A8_IDS.AFF_LIST.length);
    const idx = rest.lastIndexOf('_');
    const filter = rest.slice(0, idx);
    const page = parseInt(rest.slice(idx + 1), 10) || 0;
    await showAffiliateList(bot, chatId, filter, page, editId);
    return true;
  }
  if (data.startsWith(A8_IDS.AFF_VIEW)) {
    const num = data.slice(A8_IDS.AFF_VIEW.length);
    await showAffiliateView(bot, chatId, num, editId);
    return true;
  }
  if (data === A8_IDS.AFF_SEARCH) {
    await setState(tgId, { action: 'affiliate_search' });
    await sendOrEdit(bot, chatId, editId,
      '🔎 *PESQUISAR AFILIADO*\n\nEnvie o número, nome ou ID do afiliado.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.AFF_TOGGLE)) {
    const num = data.slice(A8_IDS.AFF_TOGGLE.length);
    const jid = `${num}@s.whatsapp.net`;
    const res = await toggleAffiliateActive(jid, admin);
    if (res.ok) await bot.sendMessage(chatId, `✅ Afiliado ${res.active ? 'ativado' : 'desativado'}.`);
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showAffiliateView(bot, chatId, num);
    return true;
  }
  if (data.startsWith(A8_IDS.AFF_BLOCK)) {
    const num = data.slice(A8_IDS.AFF_BLOCK.length);
    await setState(tgId, { action: 'block_affiliate', user_num: num });
    await sendOrEdit(bot, chatId, editId,
      `🚫 *BLOQUEAR AFILIADO ${num}*\n\nEnvie o motivo (ou /sem-motivo).`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.AFF_UNBLOCK)) {
    const num = data.slice(A8_IDS.AFF_UNBLOCK.length);
    const jid = `${num}@s.whatsapp.net`;
    const res = await unblockAffiliate(jid, admin);
    if (res.ok) await bot.sendMessage(chatId, '✅ Afiliado desbloqueado.');
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showAffiliateView(bot, chatId, num);
    return true;
  }

  // Comissões
  if (data.startsWith(A8_IDS.COMM_LIST)) {
    const rest = data.slice(A8_IDS.COMM_LIST.length);
    const idx = rest.lastIndexOf('_');
    const filter = rest.slice(0, idx);
    const page = parseInt(rest.slice(idx + 1), 10) || 0;
    await showCommissionList(bot, chatId, filter, page, editId);
    return true;
  }
  if (data.startsWith(A8_IDS.COMM_VIEW)) {
    const id = data.slice(A8_IDS.COMM_VIEW.length);
    await showCommissionView(bot, chatId, id, editId);
    return true;
  }
  if (data.startsWith(A8_IDS.COMM_CANCEL)) {
    const id = data.slice(A8_IDS.COMM_CANCEL.length);
    await setState(tgId, { action: 'cancel_commission', commission_id: id });
    await sendOrEdit(bot, chatId, editId,
      `❌ *CANCELAR COMISSÃO*\n\nComissão \`${id}\`\n\nEnvie o motivo do cancelamento.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A8_IDS.COMM_RELEASE) {
    const res = await releaseEligibleCommissions(admin);
    await bot.sendMessage(chatId,
      `✅ *Liberação executada*\n\nComissões liberadas: *${res.released}* (prazo: ${res.days} dia(s))`,
      { parse_mode: 'Markdown' }
    );
    await showCommissionList(bot, chatId, 'released', 0, null);
    return true;
  }

  // Indicações
  if (data.startsWith(A8_IDS.REF_LIST)) {
    const page = parseInt(data.slice(A8_IDS.REF_LIST.length), 10) || 0;
    await showReferralList(bot, chatId, page, editId);
    return true;
  }

  // Config
  if (data === A8_IDS.CFG_SHOW) {
    await showConfig(bot, chatId, editId);
    return true;
  }
  if (data.startsWith(A8_IDS.CFG_EDIT)) {
    const field = data.slice(A8_IDS.CFG_EDIT.length);
    const fields = {
      default_commission_percent: 'Env (ex.: `10` para 10%).',
      min_payout: 'Valor em reais (ex.: `50`).',
      release_days: 'Dias (ex.: `7`).',
    };
    await setState(tgId, { action: 'cfg_edit', field });
    await sendOrEdit(bot, chatId, editId,
      `✏️ *EDITAR ${field}*\n\n${fields[field] || 'Envie o novo valor.'}`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.CFG_TOGGLE)) {
    const field = data.slice(A8_IDS.CFG_TOGGLE.length);
    const cfg = await loadConfig();
    const newVal = !cfg[field];
    await saveConfig({ [field]: newVal }, admin);
    await bot.sendMessage(chatId, `✅ ${field} → ${newVal ? 'ON' : 'OFF'}`);
    await showConfig(bot, chatId);
    return true;
  }

  // Payouts
  if (data.startsWith(A8_IDS.PAYOUT_START)) {
    const num = data.slice(A8_IDS.PAYOUT_START.length);
    await setState(tgId, { action: 'payout_amount', user_num: num });
    await sendOrEdit(bot, chatId, editId,
      `💰 *PAGAR COMISSÃO — ${num}*\n\nEnvie o valor a pagar (em reais).`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.PAYOUT_LIST)) {
    const rest = data.slice(A8_IDS.PAYOUT_LIST.length);
    const idx = rest.lastIndexOf('_');
    const filter = rest.slice(0, idx);
    const page = parseInt(rest.slice(idx + 1), 10) || 0;
    await showPayoutList(bot, chatId, filter, page, editId);
    return true;
  }
  if (data.startsWith(A8_IDS.PAYOUT_VIEW)) {
    await showPayoutView(bot, chatId, data.slice(A8_IDS.PAYOUT_VIEW.length), editId);
    return true;
  }
  if (data.startsWith(A8_IDS.PAYOUT_PAID)) {
    const id = data.slice(A8_IDS.PAYOUT_PAID.length);
    await setState(tgId, { action: 'payout_proof', payout_id: id });
    await sendOrEdit(bot, chatId, editId,
      `✅ *CONFIRMAR PAGAMENTO ${id}*\n\nEnvie um comprovante (texto/URL) ou /sem-comprovante para marcar como pago.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.PAYOUT_CANCEL)) {
    const id = data.slice(A8_IDS.PAYOUT_CANCEL.length);
    await setState(tgId, { action: 'payout_cancel_reason', payout_id: id });
    await sendOrEdit(bot, chatId, editId,
      `❌ *CANCELAR PAGAMENTO ${id}*\n\nEnvie o motivo do cancelamento.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }

  // Ajustes
  if (data.startsWith(A8_IDS.ADJ_ADD)) {
    const num = data.slice(A8_IDS.ADJ_ADD.length);
    await setState(tgId, { action: 'adj_add', user_num: num });
    await sendOrEdit(bot, chatId, editId,
      `➕ *ADICIONAR COMISSÃO — ${num}*\n\nEnvie o valor e, na próxima mensagem, o motivo.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A8_IDS.ADJ_REM)) {
    const num = data.slice(A8_IDS.ADJ_REM.length);
    await setState(tgId, { action: 'adj_rem', user_num: num });
    await sendOrEdit(bot, chatId, editId,
      `➖ *REMOVER COMISSÃO — ${num}*\n\nEnvie o valor a remover.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A8_IDS.ADJ_HIST) {
    await showAdminHistory(bot, chatId, editId);
    return true;
  }

  // Ranking
  if (data.startsWith(A8_IDS.RANK_LIST)) {
    const rest = data.slice(A8_IDS.RANK_LIST.length);
    const idx = rest.indexOf('_');
    const period = rest.slice(0, idx);
    const sort = rest.slice(idx + 1);
    await showRanking(bot, chatId, period, sort, editId);
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// HANDLER — TEXTO
// ═══════════════════════════════════════════════════════════════════════════

async function onMessage(bot, msg, admin) {
  if (!msg?.chat?.id || !msg.from?.id) return false;
  const chatId = msg.chat.id;
  const tgId = msg.from.id;
  const text = (msg.text || '').trim();
  if (!text) return false;

  if (!admin01.hasPermission(admin, PERM)) return false;

  const state = await getState(tgId);
  if (!state || !state.action) return false;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(tgId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  // Pesquisa
  if (state.action === 'affiliate_search') {
    await clearState(tgId);
    const q = `%${text}%`;
    const r = await getPool().query(
      `SELECT DISTINCT u.referrer, a.push_name
       FROM users u JOIN users a ON a.jid = u.referrer
       WHERE u.referrer ILIKE $1 OR a.push_name ILIKE $1
       LIMIT 10`,
      [q]
    );
    if (r.rows.length === 0) {
      await bot.sendMessage(chatId, '📭 Nenhum afiliado encontrado.');
      return true;
    }
    const kb = r.rows.map((row) => [{
      text: truncate(row.push_name || bareNumber(row.referrer), 30),
      callback_data: A8_IDS.AFF_VIEW + bareNumber(row.referrer),
    }]);
    await bot.sendMessage(chatId, `🔎 *${r.rows.length} resultado(s):*`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: kb },
    });
    return true;
  }

  // Block afiliado
  if (state.action === 'block_affiliate') {
    const reason = text.toLowerCase() === '/sem-motivo' ? null : text;
    const jid = `${state.user_num}@s.whatsapp.net`;
    await blockAffiliate(jid, admin, reason);
    await clearState(tgId);
    await bot.sendMessage(chatId, `✅ Afiliado ${state.user_num} bloqueado.`);
    await showAffiliateView(bot, chatId, state.user_num);
    return true;
  }

  // Cancel commission
  if (state.action === 'cancel_commission') {
    const res = await cancelCommission(state.commission_id, text, admin);
    await clearState(tgId);
    if (res.ok) {
      await bot.sendMessage(chatId, `✅ Comissão cancelada. Bônus do afiliado: ${fmtBRL(res.bonus_after)}`);
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showCommissionList(bot, chatId, 'all', 0, null);
    return true;
  }

  // Cfg edit
  if (state.action === 'cfg_edit') {
    const field = state.field;
    let val;
    if (field === 'default_commission_percent') {
      val = parsePrice(text);
      if (val === null || val < 0 || val > 100) {
        await bot.sendMessage(chatId, '⚠️ Envie um percentual entre 0 e 100.');
        return true;
      }
    } else if (field === 'min_payout') {
      val = parsePrice(text);
      if (val === null || val < 0) { await bot.sendMessage(chatId, '⚠️ Valor inválido.'); return true; }
    } else if (field === 'release_days') {
      val = parseInt(text, 10);
      if (!Number.isFinite(val) || val < 0) { await bot.sendMessage(chatId, '⚠️ Dias inválidos.'); return true; }
    }
    await saveConfig({ [field]: val }, admin);
    await clearState(tgId);
    await bot.sendMessage(chatId, `✅ ${field} = ${val}`);
    await showConfig(bot, chatId);
    return true;
  }

  // Payout amount
  if (state.action === 'payout_amount') {
    const amount = parsePrice(text);
    if (amount === null || amount <= 0) {
      await bot.sendMessage(chatId, '⚠️ Valor inválido.');
      return true;
    }
    const jid = `${state.user_num}@s.whatsapp.net`;
    const res = await createPayout(jid, amount, admin);
    await clearState(tgId);
    if (!res.ok) {
      const msgErr = {
        below_min_payout: `❌ Valor abaixo do mínimo (${fmtBRL(res.min || 0)}).`,
        insufficient_bonus: `❌ Saldo insuficiente. Disponível: ${fmtBRL(res.available || 0)}.`,
        affiliate_blocked: '❌ Afiliado bloqueado.',
        user_not_found: '❌ Usuário não encontrado.',
      }[res.error] || `❌ Erro: ${res.error}`;
      await bot.sendMessage(chatId, msgErr);
      return true;
    }
    await bot.sendMessage(chatId,
      `✅ *Pagamento registrado*\n\n🆔 \`${res.payoutId}\`\n👤 ${state.user_num}\n💵 *${fmtBRL(res.amount)}*\n\nSaldo debitado. Marque como *pago* após realizar a transferência externa.`,
      { parse_mode: 'Markdown' }
    );
    await showPayoutView(bot, chatId, res.payoutId);
    return true;
  }

  // Payout proof
  if (state.action === 'payout_proof') {
    const proof = text.toLowerCase() === '/sem-comprovante' ? null : text;
    const res = await markPayoutPaid(state.payout_id, proof, admin);
    await clearState(tgId);
    if (res.ok) await bot.sendMessage(chatId, '✅ Pagamento marcado como realizado.');
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showPayoutView(bot, chatId, state.payout_id);
    return true;
  }

  // Payout cancel reason
  if (state.action === 'payout_cancel_reason') {
    const res = await cancelPayout(state.payout_id, text, admin);
    await clearState(tgId);
    if (res.ok) await bot.sendMessage(chatId, '✅ Pagamento cancelado. Saldo estornado.');
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showPayoutList(bot, chatId, 'all', 0, null);
    return true;
  }

  // Ajuste add
  if (state.action === 'adj_add') {
    const amount = parsePrice(text);
    if (amount === null || amount <= 0) {
      await bot.sendMessage(chatId, '⚠️ Valor inválido.');
      return true;
    }
    await setState(tgId, { action: 'adj_add_reason', user_num: state.user_num, amount });
    await bot.sendMessage(chatId, '📝 Envie o motivo (ou /sem-motivo).', {
      reply_markup: { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] },
    });
    return true;
  }
  if (state.action === 'adj_add_reason') {
    const reason = text.toLowerCase() === '/sem-motivo' ? null : text;
    const jid = `${state.user_num}@s.whatsapp.net`;
    const res = await addCommissionManual(jid, state.amount, reason, admin);
    await clearState(tgId);
    if (res.ok) await bot.sendMessage(chatId, `✅ Comissão adicionada. Novo bônus: ${fmtBRL(res.after)}`);
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showAffiliateView(bot, chatId, state.user_num);
    return true;
  }

  // Ajuste rem
  if (state.action === 'adj_rem') {
    const amount = parsePrice(text);
    if (amount === null || amount <= 0) {
      await bot.sendMessage(chatId, '⚠️ Valor inválido.');
      return true;
    }
    await setState(tgId, { action: 'adj_rem_reason', user_num: state.user_num, amount });
    await bot.sendMessage(chatId, '📝 Envie o motivo (ou /sem-motivo).', {
      reply_markup: { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A8_IDS.CANCEL }]] },
    });
    return true;
  }
  if (state.action === 'adj_rem_reason') {
    const reason = text.toLowerCase() === '/sem-motivo' ? null : text;
    const jid = `${state.user_num}@s.whatsapp.net`;
    const res = await removeCommissionManual(jid, state.amount, reason, admin);
    await clearState(tgId);
    if (res.ok) await bot.sendMessage(chatId, `✅ Comissão removida. Novo bônus: ${fmtBRL(res.after)}`);
    else await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    await showAffiliateView(bot, chatId, state.user_num);
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// CICLO DE VIDA
// ═══════════════════════════════════════════════════════════════════════════

let _initialized = false;
let _releaseScanner = null;

async function init() {
  if (_initialized) return;
  await initSchema();
  if (!_releaseScanner) {
    _releaseScanner = setInterval(() => {
      releaseEligibleCommissions().catch((err) =>
        console.error('[ADMIN8] release scanner:', err.message)
      );
    }, 10 * 60 * 1000);
  }
  _initialized = true;
  console.log('[ADMIN8] Módulo 8 (Afiliados e Comissões) inicializado.');
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

module.exports = {
  A8_IDS,
  init,
  onCallback,
  onMessage,

  // Dashboard
  getDashboard,

  // Config
  loadConfig,
  saveConfig,

  // Afiliados
  listAffiliates,
  getAffiliate,
  getAffiliateFullProfile,
  toggleAffiliateActive,
  blockAffiliate,
  unblockAffiliate,

  // Comissões
  listCommissions,
  getCommission,
  releaseEligibleCommissions,
  cancelCommission,

  // Indicações
  listReferrals,

  // Payouts
  createPayout,
  markPayoutPaid,
  cancelPayout,
  listPayouts,

  // Ajustes
  addCommissionManual,
  removeCommissionManual,

  // Ranking
  getRanking,

  // Utils
  fmtBRL,
  fmtDate,
  escMd,
};

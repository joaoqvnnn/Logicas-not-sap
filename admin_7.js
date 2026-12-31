'use strict';

// ============================================================================
// MÓDULO 7 — PAINEL ADMINISTRADOR — PAGAMENTOS E CARTEIRA
// Dependências: pg, axios, crypto, admin_01.js, admin_02.js
// Integração: m2_payments, m2_configs, users, financial_history,
//             membro_02 (invalidateConfigCache / createPixCharge),
//             admin_06 (consome estoque após venda)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
const axios = require('axios');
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
    CREATE TABLE IF NOT EXISTS m7_mp_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS m7_bonus_tiers (
      id TEXT PRIMARY KEY,
      min_amount NUMERIC(12,2) NOT NULL,
      max_amount NUMERIC(12,2),
      bonus_type TEXT NOT NULL DEFAULT 'percent',
      bonus_value NUMERIC(12,2) NOT NULL,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m7_tiers_active ON m7_bonus_tiers(active, min_amount);

    CREATE TABLE IF NOT EXISTS m7_bonus_grants (
      payment_id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      tier_id TEXT,
      granted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m7_grants_jid ON m7_bonus_grants(jid);

    CREATE TABLE IF NOT EXISTS m7_refund_requests (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      payment_id TEXT,
      amount NUMERIC(12,2) NOT NULL,
      reason TEXT,
      status TEXT DEFAULT 'pending',
      admin_tg_id BIGINT,
      admin_name TEXT,
      provider_refund_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS m7_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      admin_name TEXT,
      operation TEXT NOT NULL,
      item_id TEXT,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m7_hist_created ON m7_history(created_at DESC);

    ALTER TABLE m2_payments ADD COLUMN IF NOT EXISTS bonus_granted BOOLEAN DEFAULT FALSE;
  `);
}

// ═══════════════════════════════════════════════════════════════════════════
// IDENTIFICADORES
// ═══════════════════════════════════════════════════════════════════════════

const A7_IDS = {
  MENU: 'adm_7',
  DASHBOARD: 'a7_dash',

  // MP
  MP_SHOW: 'a7_mp',
  MP_TEST: 'a7_mp_t',
  MP_TOGGLE: 'a7_mp_g',
  MP_EDIT_TOKEN: 'a7_mp_tk',
  MP_EDIT_URL: 'a7_mp_u',
  MP_EDIT_PROV: 'a7_mp_p',

  // PIX config
  PIX_SHOW: 'a7_px',
  PIX_EDIT_AMTS: 'a7_px_a',
  PIX_EDIT_RANGE: 'a7_px_r',
  PIX_EDIT_EXP: 'a7_px_e',

  // Payments
  PAY_LIST: 'a7_pl_',
  PAY_VIEW: 'a7_pv_',
  PAY_SEARCH: 'a7_ps',

  // Wallet
  WALLET_SEARCH: 'a7_ws',
  WALLET_USER: 'a7_wu_',

  // Bonus
  BONUS_LIST: 'a7_bl',
  BONUS_NEW: 'a7_bn',
  BONUS_EDIT: 'a7_be_',
  BONUS_DEL: 'a7_bd_',
  BONUS_TOGGLE: 'a7_bt_',
  BONUS_SCAN: 'a7_bscan',

  // Generate PIX
  GEN_LIST: 'a7_gl_',
  GEN_USER: 'a7_gu_',

  // Refunds
  REFUND_LIST: 'a7_rl',
  REFUND_VIEW: 'a7_rv_',

  // History
  HIST_SEARCH: 'a7_hs',
  HIST_USER: 'a7_hu_',

  // Confirmations
  CONFIRM: 'a7_ok',
  CANCEL: 'a7_no',
  SKIP: 'a7_skip',
};

const PERM = 'payments';
const PAGE_SIZE = 8;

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

function genId(prefix = 'm7') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// CRIPTOGRAFIA (para MP credentials)
// ═══════════════════════════════════════════════════════════════════════════

function getEncryptionKey() {
  const raw = process.env.A7_ENCRYPTION_KEY || process.env.M3_ENCRYPTION_KEY;
  if (!raw) throw new Error('A7_ENCRYPTION_KEY ou M3_ENCRYPTION_KEY não configurada');
  if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch { /* ignore */ }
  return crypto.createHash('sha256').update(raw).digest();
}

function encryptValue(plain) {
  try {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return 'enc:' + Buffer.concat([iv, tag, enc]).toString('base64');
  } catch (err) {
    console.warn('[ADMIN7] encryptValue falhou, salvando texto plano:', err.message);
    return 'raw:' + String(plain);
  }
}

function decryptValue(encoded) {
  if (!encoded) return null;
  if (encoded.startsWith('raw:')) return encoded.slice(4);
  if (!encoded.startsWith('enc:')) return encoded;
  try {
    const key = getEncryptionKey();
    const data = Buffer.from(encoded.slice(4), 'base64');
    const iv = data.slice(0, 12);
    const tag = data.slice(12, 28);
    const enc = data.slice(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch (err) {
    console.error('[ADMIN7] decryptValue falhou:', err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// LOG
// ═══════════════════════════════════════════════════════════════════════════

async function logAction(admin, operation, itemId = null, details = {}) {
  try {
    await getPool().query(
      `INSERT INTO m7_history (telegram_id, admin_name, operation, item_id, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [admin?.telegram_id || null, admin?.name || 'Admin', operation, itemId, JSON.stringify(details)]
    );
  } catch (err) {
    console.error('[ADMIN7] logAction:', err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG — MP / PIX
// ═══════════════════════════════════════════════════════════════════════════

async function getMpConfig(key) {
  const r = await getPool().query('SELECT value FROM m7_mp_config WHERE key = $1', [key]);
  return r.rows[0]?.value || null;
}

async function setMpConfig(key, value) {
  const encoded = value === null ? null : encryptValue(value);
  await getPool().query(
    `INSERT INTO m7_mp_config (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [key, encoded]
  );
}

async function getEffectiveMp() {
  // Prioridade: env vars (M2 usa env). Se não houver, usa DB (informativo).
  const env = {
    provider: (process.env.PIX_PROVIDER || '').toLowerCase(),
    apiKey: process.env.PIX_API_KEY || '',
    apiUrl: process.env.PIX_API_URL || '',
  };
  const db = {
    provider: (await getMpConfig('provider')) || '',
    apiKey: decryptValue(await getMpConfig('api_key')) || '',
    apiUrl: (await getMpConfig('api_url')) || '',
  };
  return {
    env,
    db,
    effective: {
      provider: env.provider || db.provider,
      apiKey: env.apiKey || db.apiKey,
      apiUrl: env.apiUrl || db.apiUrl,
    },
    source: env.apiKey ? 'env' : db.apiKey ? 'db' : 'none',
  };
}

async function getM2RootConfig() {
  const r = await getPool().query(
    `SELECT value FROM m2_configs WHERE key = 'root' LIMIT 1`
  );
  return r.rows[0]?.value || {};
}

async function updateM2RootConfig(patch) {
  const db = getPool();
  const cur = await getM2RootConfig();
  const merged = { ...cur, ...patch };
  await db.query(
    `INSERT INTO m2_configs (key, value, updated_at) VALUES ('root', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(merged)]
  );
  try {
    const m2 = require('./membro_02');
    if (typeof m2.invalidateConfigCache === 'function') m2.invalidateConfigCache();
  } catch (e) { /* ignore */ }
  return merged;
}

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD FINANCEIRO
// ═══════════════════════════════════════════════════════════════════════════

async function getDashboard() {
  const db = getPool();
  const tz = `AT TIME ZONE 'America/Sao_Paulo'`;
  const q = [
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t, COUNT(*)::int AS c FROM m2_payments WHERE status='paid' AND (paid_at ${tz})::date = (NOW() ${tz})::date`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m2_payments WHERE status='paid' AND (paid_at ${tz}) >= date_trunc('month', NOW() ${tz})`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m2_payments WHERE status='paid' AND (paid_at ${tz}) >= date_trunc('year', NOW() ${tz})`),
    db.query(`SELECT COALESCE(SUM(amount),0)::numeric AS t FROM m2_payments WHERE status='paid'`),
    db.query(`SELECT COUNT(*)::int AS c FROM m2_payments WHERE status='paid'`),
    db.query(`SELECT COUNT(*)::int AS c FROM m2_payments WHERE status='pending' AND expires_at > NOW()`),
    db.query(`SELECT COUNT(*)::int AS c FROM m2_payments WHERE status IN ('expired','cancelled','canceled')`),
    db.query(`SELECT COUNT(*)::int AS c FROM m2_payments`),
    db.query(`SELECT COUNT(*)::int AS c, COALESCE(SUM(price_paid),0)::numeric AS t FROM m3_purchases WHERE status IN ('processing','completed','delivered')`),
    db.query(`SELECT COALESCE(SUM(balance),0)::numeric AS t FROM users`),
    db.query(`SELECT COALESCE(SUM(bonus_balance),0)::numeric AS t FROM users`),
  ];
  const [today, month, year, total, approved, pending, cancelled, generated, sales, totalBalance, totalBonus] = await Promise.all(q);
  return {
    todayTotal: Number(today.rows[0].t),
    todayCount: today.rows[0].c,
    monthTotal: Number(month.rows[0].t),
    yearTotal: Number(year.rows[0].t),
    totalReceived: Number(total.rows[0].t),
    approvedCount: approved.rows[0].c,
    pendingCount: pending.rows[0].c,
    cancelledCount: cancelled.rows[0].c,
    totalGenerated: generated.rows[0].c,
    salesCount: sales.rows[0].c,
    salesTotal: Number(sales.rows[0].t),
    usersBalance: Number(totalBalance.rows[0].t),
    usersBonus: Number(totalBonus.rows[0].t),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ESTADO (via admin_01)
// ═══════════════════════════════════════════════════════════════════════════

async function setState(tgId, data) { await admin01.setAdminState(tgId, 7, data); }
async function clearState(tgId) { await admin01.clearAdminState(tgId); }
async function getState(tgId) {
  const st = await admin01.getAdminState(tgId);
  if (!st || st.module !== 7) return null;
  return st.data || {};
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
  const mp = await getEffectiveMp();
  const mpStatus = mp.effective.apiKey ? `✅ ${mp.effective.provider || 'configurado'}` : '❌ não configurado';
  const text = [
    '💰 *PAGAMENTOS E CARTEIRA*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    '📊 *Financeiro*',
    `• Hoje: *${fmtBRL(d.todayTotal)}* (${d.todayCount} pag.)`,
    `• Mês: *${fmtBRL(d.monthTotal)}*`,
    `• Ano: *${fmtBRL(d.yearTotal)}*`,
    `• Total recebido: *${fmtBRL(d.totalReceived)}*`,
    '',
    `• Pagamentos aprovados: *${d.approvedCount}*`,
    `• Pendentes: *${d.pendingCount}*`,
    `• Cancelados/Expirados: *${d.cancelledCount}*`,
    `• Total gerado: *${d.totalGenerated}*`,
    '',
    `🛍️ Vendas: *${d.salesCount}* — ${fmtBRL(d.salesTotal)}`,
    `💳 Saldo em carteiras: *${fmtBRL(d.usersBalance)}*`,
    `💎 Bônus em contas: *${fmtBRL(d.usersBonus)}*`,
    '',
    `🔌 MP: ${mpStatus}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [{ text: '📊 Dashboard Completo', callback_data: A7_IDS.DASHBOARD }],
      [
        { text: '💳 Pagamentos', callback_data: A7_IDS.PAY_LIST + 'all_0' },
        { text: '🔎 Buscar Pagamento', callback_data: A7_IDS.PAY_SEARCH },
      ],
      [
        { text: '👛 Carteiras', callback_data: A7_IDS.WALLET_SEARCH },
        { text: '🧾 Histórico', callback_data: A7_IDS.HIST_SEARCH },
      ],
      [
        { text: '🎁 Bônus de Recarga', callback_data: A7_IDS.BONUS_LIST },
        { text: '➕ Gerar PIX', callback_data: A7_IDS.GEN_LIST + '0' },
      ],
      [
        { text: '🔌 Mercado Pago', callback_data: A7_IDS.MP_SHOW },
        { text: '⚙️ PIX Config', callback_data: A7_IDS.PIX_SHOW },
      ],
      [{ text: '💸 Reembolsos', callback_data: A7_IDS.REFUND_LIST }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, text, kb);
}

// ═══════════════════════════════════════════════════════════════════════════
// MERCADO PAGO — TELAS
// ═══════════════════════════════════════════════════════════════════════════

async function showMpConfig(bot, chatId, editId) {
  const mp = await getEffectiveMp();
  const mask = (s) => {
    if (!s) return '_não definido_';
    if (s.length <= 8) return '•'.repeat(s.length);
    return s.slice(0, 4) + '•'.repeat(Math.min(12, s.length - 8)) + s.slice(-4);
  };
  const text = [
    '🔌 *INTEGRAÇÃO MERCADO PAGO*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `📡 Provider: *${escMd(mp.effective.provider || 'não definido')}*`,
    `🔑 API Key: \`${mask(mp.effective.apiKey)}\``,
    `🌐 URL: ${escMd(mp.effective.apiUrl || 'não definida')}`,
    '',
    `📍 Origem atual: *${mp.source}*`,
    mp.source === 'env'
      ? '_Ambiente (Render) — alterações exigem atualização das variáveis de ambiente e restart._'
      : '_Configuração salva no banco (informativa). Para o M2 usar, defina PIX_PROVIDER/PIX_API_KEY/PIX_API_URL nas variáveis de ambiente._',
    '',
    `🆔 `, 
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [{ text: '🔑 Editar API Key (banco)', callback_data: A7_IDS.MP_EDIT_TOKEN }],
      [{ text: '🌐 Editar URL (banco)', callback_data: A7_IDS.MP_EDIT_URL }],
      [{ text: '📡 Editar Provider (banco)', callback_data: A7_IDS.MP_EDIT_PROV }],
      [{ text: '🔍 Testar Conexão', callback_data: A7_IDS.MP_TEST }],
      [{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, text, kb);
}

async function testMpConnection(bot, chatId) {
  const mp = await getEffectiveMp();
  if (!mp.effective.apiKey || !mp.effective.apiUrl) {
    await bot.sendMessage(chatId, '❌ Configure API Key e URL antes de testar.');
    return;
  }
  try {
    const url = `${mp.effective.apiUrl}/v1/payments/search?limit=1`;
    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${mp.effective.apiKey}` },
      timeout: 10000,
    });
    await bot.sendMessage(
      chatId,
      `✅ *Conexão OK*\n\nHTTP ${res.status}\nOrigem: \`${mp.source}\``,
      { parse_mode: 'Markdown' }
    );
  } catch (err) {
    const st = err.response?.status || '?';
    const msg = err.response?.data?.message || err.message;
    await bot.sendMessage(
      chatId,
      `❌ *Falha na conexão*\n\nHTTP ${st}\n\`${escMd(msg)}\``,
      { parse_mode: 'Markdown' }
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// PIX CONFIG
// ═══════════════════════════════════════════════════════════════════════════

async function showPixConfig(bot, chatId, editId) {
  const root = await getM2RootConfig();
  const amounts = root.fixedAmounts || [5, 10, 8, 20];
  const min = root.minAmount ?? 5;
  const max = root.maxAmount ?? 500;
  const exp = root.pixExpirationSeconds ?? 120;

  const text = [
    '⚙️ *CONFIGURAÇÃO PIX*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `💵 Valores fixos: *${amounts.map((a) => fmtBRL(a)).join(', ')}*`,
    `📉 Valor mínimo: *${fmtBRL(min)}*`,
    `📈 Valor máximo: *${fmtBRL(max)}*`,
    `⏱️ Expiração: *${exp} segundos* (${Math.round(exp / 60)} min)`,
    '',
    '_Estas configurações são lidas pelo Módulo 2 (PIX) imediatamente._',
  ].join('\n');

  const kb = {
    inline_keyboard: [
      [{ text: '💵 Editar Valores Fixos', callback_data: A7_IDS.PIX_EDIT_AMTS }],
      [{ text: '📊 Editar Min/Max', callback_data: A7_IDS.PIX_EDIT_RANGE }],
      [{ text: '⏱️ Editar Expiração', callback_data: A7_IDS.PIX_EDIT_EXP }],
      [{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, text, kb);
}

// ═══════════════════════════════════════════════════════════════════════════
// PAGAMENTOS — LISTAGEM
// ═══════════════════════════════════════════════════════════════════════════

async function listPayments({ filter = 'all', page = 0, search = null } = {}) {
  const db = getPool();
  const where = ['1=1'];
  const params = [];
  let i = 1;

  if (filter === 'paid') where.push(`status = 'paid'`);
  else if (filter === 'pending') where.push(`status = 'pending' AND expires_at > NOW()`);
  else if (filter === 'expired') where.push(`status IN ('expired','cancelled','canceled')`);
  else if (filter === 'today') where.push(`(paid_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date`);

  if (search) {
    where.push(`(id ILIKE $${i} OR jid ILIKE $${i} OR provider_payment_id ILIKE $${i} OR provider_txid ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }

  const wSql = where.join(' AND ');
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM m2_payments WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;

  params.push(PAGE_SIZE);
  params.push(page * PAGE_SIZE);
  const rowsRes = await db.query(
    `SELECT * FROM m2_payments WHERE ${wSql} ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
    params
  );

  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

async function showPaymentsList(bot, chatId, filter, page, editId) {
  const { rows, total, totalPages } = await listPayments({ filter, page });
  const filterLabel = { all: 'TODOS', paid: 'APROVADOS', pending: 'PENDENTES', expired: 'EXPIRADOS/CANCELADOS', today: 'HOJE' }[filter] || 'TODOS';
  const lines = [`💳 *PAGAMENTOS — ${filterLabel}*`, '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  if (rows.length === 0) lines.push('_Nenhum pagamento encontrado._');
  else {
    for (const p of rows) {
      const ic = p.status === 'paid' ? '✅' : p.status === 'pending' ? '⏳' : '❌';
      lines.push(
        `${ic} *${fmtBRL(p.amount)}* — \`${p.id}\``,
        `👤 \`${bareNumber(p.jid)}\`  •  📅 ${fmtDate(p.created_at)}`,
        ''
      );
      kb.push([{ text: `${ic} ${fmtBRL(p.amount)} — ${truncate(p.jid, 20)}`, callback_data: A7_IDS.PAY_VIEW + p.id }]);
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: A7_IDS.PAY_LIST + filter + '_' + (page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: A7_IDS.PAY_LIST + filter + '_' + (page + 1) });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '✅ Aprovados', callback_data: A7_IDS.PAY_LIST + 'paid_0' },
    { text: '⏳ Pendentes', callback_data: A7_IDS.PAY_LIST + 'pending_0' },
  ]);
  kb.push([
    { text: '❌ Cancelados', callback_data: A7_IDS.PAY_LIST + 'expired_0' },
    { text: '📅 Hoje', callback_data: A7_IDS.PAY_LIST + 'today_0' },
  ]);
  kb.push([{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }]);

  await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
}

async function showPaymentView(bot, chatId, paymentId, editId) {
  const r = await getPool().query('SELECT * FROM m2_payments WHERE id = $1', [paymentId]);
  if (r.rows.length === 0) {
    await bot.sendMessage(chatId, '❌ Pagamento não encontrado.');
    return;
  }
  const p = r.rows[0];
  const ic = p.status === 'paid' ? '✅' : p.status === 'pending' ? '⏳' : '❌';

  const lines = [
    '💳 *DETALHES DO PAGAMENTO*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `🆔 \`${p.id}\``,
    `📌 Status: ${ic} *${p.status}*`,
    `💰 Valor: *${fmtBRL(p.amount)}*`,
    `📝 Produto: ${escMd(p.product_name || 'Recarga')}`,
    `👤 Usuário: \`${bareNumber(p.jid)}\``,
    '',
    `💳 Provider ID: \`${p.provider_payment_id || '-'}\``,
    `🔑 TXID: \`${p.provider_txid || '-'}\``,
    '',
    `📅 Criado em: ${fmtDate(p.created_at)}`,
    `⏰ Expira: ${fmtDate(p.expires_at)}`,
    `✅ Pago em: ${fmtDate(p.paid_at)}`,
    `🎁 Bônus concedido: ${p.bonus_granted ? '✅' : '❌'}`,
    '',
    p.pix_code ? `🔑 PIX (início): \`${truncate(p.pix_code, 40)}\`` : '',
  ].filter(Boolean).join('\n');

  const kb = [
    [{ text: '👤 Ver Usuário', callback_data: A7_IDS.WALLET_USER + bareNumber(p.jid) }],
    [{ text: '⬅️ Voltar', callback_data: A7_IDS.PAY_LIST + 'all_0' }],
  ];
  await sendOrEdit(bot, chatId, editId, lines, { inline_keyboard: kb });
}

// ═══════════════════════════════════════════════════════════════════════════
// CARTEIRA — VISUALIZAÇÃO (operações financeiras delegadas ao admin_02)
// ═══════════════════════════════════════════════════════════════════════════

async function showWalletUser(bot, chatId, num, editId) {
  const jid = `${num}@s.whatsapp.net`;
  const r = await getPool().query(
    `SELECT jid, push_name, balance, bonus_balance, banned, access_granted, created_at
     FROM users WHERE jid = $1`,
    [jid]
  );
  if (r.rows.length === 0) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  const u = r.rows[0];

  const histRes = await getPool().query(
    `SELECT operation_type, amount, created_at, description
     FROM financial_history WHERE jid = $1 ORDER BY created_at DESC LIMIT 10`,
    [jid]
  );

  const lines = [
    '👛 *CARTEIRA DO USUÁRIO*',
    '',
    `📝 Nome: *${escMd(u.push_name || 'Sem nome')}*`,
    `📱 Número: ${num}`,
    `💰 Saldo: *${fmtBRL(u.balance)}*`,
    `💎 Bônus: *${fmtBRL(u.bonus_balance)}*`,
    `🟢 Ativo: ${u.access_granted && !u.banned ? '✅' : '❌'}`,
    '',
    '📜 *Últimas movimentações:*',
  ];
  if (histRes.rows.length === 0) lines.push('_Nenhuma movimentação._');
  else {
    for (const h of histRes.rows) {
      const ic = h.amount >= 0 ? '➕' : '➖';
      lines.push(`${ic} ${fmtDate(h.created_at)} — ${h.operation_type} ${fmtBRL(Math.abs(h.amount))}`);
    }
  }

  const kb = {
    inline_keyboard: [
      [
        { text: '💰 Adicionar Saldo', callback_data: `a7_ws_add_${num}` },
        { text: '➖ Remover Saldo', callback_data: `a7_ws_rem_${num}` },
      ],
      [
        { text: '💎 Adicionar Bônus', callback_data: `a7_ws_addb_${num}` },
        { text: '➖ Remover Bônus', callback_data: `a7_ws_remb_${num}` },
      ],
      [{ text: '📜 Histórico Completo', callback_data: A7_IDS.HIST_USER + num }],
      [{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }],
    ],
  };
  await sendOrEdit(bot, chatId, editId, lines.join('\n'), kb);
}

// ═══════════════════════════════════════════════════════════════════════════
// BÔNUS DE RECARGA
// ═══════════════════════════════════════════════════════════════════════════

async function listBonusTiers() {
  const r = await getPool().query('SELECT * FROM m7_bonus_tiers ORDER BY min_amount ASC');
  return r.rows;
}

async function getBonusTier(id) {
  const r = await getPool().query('SELECT * FROM m7_bonus_tiers WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function createBonusTier(data, admin) {
  const id = genId('tier');
  try {
    const r = await getPool().query(
      `INSERT INTO m7_bonus_tiers (id, min_amount, max_amount, bonus_type, bonus_value, active)
       VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING *`,
      [id, data.min_amount, data.max_amount, data.bonus_type, data.bonus_value]
    );
    await logAction(admin, 'bonus_tier_create', id, data);
    return { ok: true, tier: r.rows[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function updateBonusTier(id, patch, admin) {
  const before = await getBonusTier(id);
  if (!before) return { ok: false, error: 'not_found' };
  const allowed = ['min_amount', 'max_amount', 'bonus_type', 'bonus_value', 'active'];
  const sets = [];
  const params = [];
  let i = 1;
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = $${i}`);
      params.push(patch[k]);
      i += 1;
    }
  }
  if (sets.length === 0) return { ok: true, tier: before };
  sets.push('updated_at = NOW()');
  params.push(id);
  const r = await getPool().query(
    `UPDATE m7_bonus_tiers SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
    params
  );
  await logAction(admin, 'bonus_tier_update', id, { before, after: r.rows[0] });
  return { ok: true, tier: r.rows[0] };
}

async function deleteBonusTier(id, admin) {
  const r = await getPool().query('DELETE FROM m7_bonus_tiers WHERE id = $1 RETURNING *', [id]);
  if (r.rows.length === 0) return { ok: false, error: 'not_found' };
  await logAction(admin, 'bonus_tier_delete', id, r.rows[0]);
  return { ok: true };
}

async function calculateBonusForAmount(amount) {
  const tiers = await getPool().query(
    `SELECT * FROM m7_bonus_tiers
     WHERE active = TRUE AND min_amount <= $1
       AND (max_amount IS NULL OR max_amount >= $1)
     ORDER BY min_amount DESC LIMIT 1`,
    [amount]
  );
  if (tiers.rows.length === 0) return null;
  const t = tiers.rows[0];
  const bonus = t.bonus_type === 'percent'
    ? Math.round(Number(amount) * Number(t.bonus_value) / 100 * 100) / 100
    : Number(t.bonus_value);
  return { tier: t, bonusAmount: bonus };
}

/**
 * Processa concessão de bônus para pagamentos aprovados ainda não processados.
 * Idempotente via tabela m7_bonus_grants.
 */
async function processPendingBonusGrants(admin = null) {
  const db = getPool();
  const pending = await db.query(`
    SELECT p.id, p.jid, p.amount, p.paid_at
    FROM m2_payments p
    WHERE p.status = 'paid'
      AND p.bonus_granted = FALSE
      AND NOT EXISTS (SELECT 1 FROM m7_bonus_grants g WHERE g.payment_id = p.id)
    ORDER BY p.paid_at ASC
    LIMIT 50
  `);

  let granted = 0;
  let skipped = 0;
  const failures = [];

  for (const p of pending.rows) {
    try {
      const calc = await calculateBonusForAmount(p.amount);
      if (!calc || calc.bonusAmount <= 0) {
        // Sem tier aplicável: só marca como "verificado" para não reprocessar
        await db.query(
          `UPDATE m2_payments SET bonus_granted = TRUE WHERE id = $1`,
          [p.id]
        );
        skipped += 1;
        continue;
      }

      // Insere registro de grant antes de creditar (evita duplicidade por race)
      const ins = await db.query(
        `INSERT INTO m7_bonus_grants (payment_id, jid, amount, tier_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (payment_id) DO NOTHING
         RETURNING payment_id`,
        [p.id, p.jid, calc.bonusAmount, calc.tier.id]
      );
      if (ins.rowCount === 0) {
        // Já processado por outra execução
        await db.query(`UPDATE m2_payments SET bonus_granted = TRUE WHERE id = $1`, [p.id]);
        skipped += 1;
        continue;
      }

      // Credita via admin_02 (usa financial_history)
      const res = await admin02.adjustBonus(p.jid, calc.bonusAmount, 'add', {
        telegram_id: admin?.telegram_id || 0,
        name: admin?.name || 'Sistema (bônus auto)',
        username: admin?.username,
      }, `Bônus de recarga (${calc.tier.bonus_type === 'percent' ? calc.tier.bonus_value + '%' : 'fixo'}) pag ${p.id}`);

      if (!res.ok) {
        // Rollback do grant
        await db.query('DELETE FROM m7_bonus_grants WHERE payment_id = $1', [p.id]);
        failures.push({ paymentId: p.id, error: res.error });
        continue;
      }

      await db.query(`UPDATE m2_payments SET bonus_granted = TRUE WHERE id = $1`, [p.id]);
      granted += 1;
    } catch (err) {
      failures.push({ paymentId: p.id, error: err.message });
    }
  }

  return { granted, skipped, failures, total: pending.rows.length };
}

// ═══════════════════════════════════════════════════════════════════════════
// GERAR PIX PARA USUÁRIO
// ═══════════════════════════════════════════════════════════════════════════

async function generatePixForUser(userNum, amount, admin) {
  let m2;
  try {
    m2 = require('./membro_02');
  } catch {
    return { ok: false, error: 'm2_unavailable' };
  }

  const jid = `${userNum}@s.whatsapp.net`;
  const userCheck = await getPool().query('SELECT jid FROM users WHERE jid = $1', [jid]);
  if (userCheck.rows.length === 0) return { ok: false, error: 'user_not_found' };

  let charge;
  try {
    charge = await m2.createPixCharge?.({
      paymentId: genId('adm7'),
      amount,
      description: `Recarga admin — ${userNum}`,
      expiresSeconds: 120,
    });
  } catch (err) {
    return { ok: false, error: `pix_api: ${err.message}` };
  }
  // Fallback: se createPixCharge não existir, chamar via env direto
  if (!charge) {
    try {
      const provider = (process.env.PIX_PROVIDER || '').toLowerCase();
      const apiKey = process.env.PIX_API_KEY;
      const apiUrl = process.env.PIX_API_URL;
      if (!apiKey || !apiUrl) return { ok: false, error: 'pix_env_missing' };

      if (provider === 'mercado_pago' || provider === 'mercadopago') {
        const r = await axios.post(`${apiUrl}/v1/payments`, {
          transaction_amount: Number(amount),
          description: `Recarga admin — ${userNum}`,
          external_reference: genId('adm7'),
          date_of_expiration: new Date(Date.now() + 120000).toISOString(),
          payment_method_id: 'pix',
          payer: { email: 'admin@example.com', first_name: 'Admin' },
        }, { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': genId('idem') }, timeout: 15000 });
        const tx = r.data?.point_of_interaction?.transaction_data;
        charge = {
          providerPaymentId: String(r.data.id),
          pixCode: tx?.qr_code,
          qrCodeImage: tx?.qr_code_base64 ? `data:image/png;base64,${tx.qr_code_base64}` : null,
        };
      } else if (provider === 'asaas') {
        const cust = await axios.post(`${apiUrl}/v3/customers`, { name: 'Admin Generated', cpfCnpj: '00000000000' }, { headers: { access_token: apiKey, 'Content-Type': 'application/json' } });
        const pay = await axios.post(`${apiUrl}/v3/payments`, {
          customer: cust.data.id,
          billingType: 'PIX',
          value: Number(amount),
          dueDate: new Date(Date.now() + 120000).toISOString().slice(0, 10),
          description: `Recarga admin — ${userNum}`,
          externalReference: genId('adm7'),
        }, { headers: { access_token: apiKey, 'Content-Type': 'application/json' } });
        const qr = await axios.get(`${apiUrl}/v3/payments/${pay.data.id}/pixQrCode`, { headers: { access_token: apiKey } });
        charge = {
          providerPaymentId: String(pay.data.id),
          pixCode: qr.data.payload,
          qrCodeImage: qr.data.encodedImage ? `data:image/png;base64,${qr.data.encodedImage}` : null,
        };
      } else {
        return { ok: false, error: 'pix_provider_unknown' };
      }
    } catch (err) {
      return { ok: false, error: `pix_manual_api: ${err.message}` };
    }
  }

  if (!charge?.pixCode) return { ok: false, error: 'no_pix_code' };

  // Cria registro em m2_payments (aparecerá em M2 e no histórico)
  const paymentId = genId('adm7');
  const expiresAt = new Date(Date.now() + 120000);
  const inserted = await getPool().query(
    `INSERT INTO m2_payments
      (id, jid, type, product_name, amount, status, pix_code, qr_code_image,
       provider_payment_id, expires_at, created_at, updated_at)
     VALUES ($1,$2,'topup','Recarga admin',$3,'pending',$4,$5,$6,$7,NOW(),NOW())
     RETURNING *`,
    [paymentId, jid, amount, charge.pixCode, charge.qrCodeImage || null, charge.providerPaymentId, expiresAt]
  );

  await logAction(admin, 'generate_pix', paymentId, { jid, amount });

  return { ok: true, payment: inserted.rows[0] };
}

// ═══════════════════════════════════════════════════════════════════════════
// REFUNDS
// ═══════════════════════════════════════════════════════════════════════════

async function listRefunds() {
  const r = await getPool().query('SELECT * FROM m7_refund_requests ORDER BY created_at DESC LIMIT 20');
  return r.rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// HISTÓRICO FINANCEIRO
// ═══════════════════════════════════════════════════════════════════════════

async function getUserFinancialHistory(jid, limit = 50) {
  const r = await getPool().query(
    `SELECT id, operation_type, amount, balance_before, balance_after,
            bonus_before, bonus_after, description, created_at
     FROM financial_history WHERE jid = $1
     ORDER BY created_at DESC LIMIT $2`,
    [jid, limit]
  );
  return r.rows;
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

  // Entrada
  if (data === A7_IDS.MENU || data === 'adm_7') {
    await clearState(tgId);
    await showMenu(bot, chatId, editId);
    return true;
  }
  if (data === A7_IDS.DASHBOARD) {
    await showMenu(bot, chatId, editId);
    return true;
  }

  // Cancelar
  if (data === A7_IDS.CANCEL) {
    await clearState(tgId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  // ─── Mercado Pago
  if (data === A7_IDS.MP_SHOW) {
    await showMpConfig(bot, chatId, editId);
    return true;
  }
  if (data === A7_IDS.MP_TEST) {
    await testMpConnection(bot, chatId);
    return true;
  }
  if (data === A7_IDS.MP_EDIT_TOKEN) {
    await setState(tgId, { action: 'mp_edit', field: 'api_key' });
    await sendOrEdit(bot, chatId, editId,
      '🔑 *EDITAR API KEY (MERCADO PAGO)*\n\nEnvie o novo token. Será armazenado criptografado no banco.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A7_IDS.MP_EDIT_URL) {
    await setState(tgId, { action: 'mp_edit', field: 'api_url' });
    await sendOrEdit(bot, chatId, editId,
      '🌐 *EDITAR API URL*\n\nEnvie a URL (ex.: `https://api.mercadopago.com`).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A7_IDS.MP_EDIT_PROV) {
    await setState(tgId, { action: 'mp_edit', field: 'provider' });
    await sendOrEdit(bot, chatId, editId,
      '📡 *EDITAR PROVIDER*\n\nEnvie: `mercado_pago`, `asaas` ou `generic`.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }

  // ─── PIX Config
  if (data === A7_IDS.PIX_SHOW) {
    await showPixConfig(bot, chatId, editId);
    return true;
  }
  if (data === A7_IDS.PIX_EDIT_AMTS) {
    await setState(tgId, { action: 'pix_edit', field: 'fixedAmounts' });
    await sendOrEdit(bot, chatId, editId,
      '💵 *EDITAR VALORES FIXOS*\n\nEnvie os valores separados por vírgula (ex.: `5,10,20,50`).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A7_IDS.PIX_EDIT_RANGE) {
    await setState(tgId, { action: 'pix_edit', field: 'range' });
    await sendOrEdit(bot, chatId, editId,
      '📊 *EDITAR MIN/MAX*\n\nEnvie `mín,máx` (ex.: `5,500`).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data === A7_IDS.PIX_EDIT_EXP) {
    await setState(tgId, { action: 'pix_edit', field: 'pixExpirationSeconds' });
    await sendOrEdit(bot, chatId, editId,
      '⏱️ *EDITAR EXPIRAÇÃO*\n\nEnvie o tempo em segundos (ex.: `120`).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }

  // ─── Pagamentos
  if (data.startsWith(A7_IDS.PAY_LIST)) {
    const rest = data.slice(A7_IDS.PAY_LIST.length);
    const idx = rest.lastIndexOf('_');
    const filter = rest.slice(0, idx);
    const page = parseInt(rest.slice(idx + 1), 10) || 0;
    await showPaymentsList(bot, chatId, filter, page, editId);
    return true;
  }
  if (data.startsWith(A7_IDS.PAY_VIEW)) {
    await showPaymentView(bot, chatId, data.slice(A7_IDS.PAY_VIEW.length), editId);
    return true;
  }
  if (data === A7_IDS.PAY_SEARCH) {
    await setState(tgId, { action: 'payment_search' });
    await sendOrEdit(bot, chatId, editId,
      '🔎 *PESQUISAR PAGAMENTO*\n\nEnvie o ID do pagamento, número do usuário ou provider ID.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }

  // ─── Carteira
  if (data === A7_IDS.WALLET_SEARCH) {
    await setState(tgId, { action: 'wallet_search' });
    await sendOrEdit(bot, chatId, editId,
      '👛 *PESQUISAR CARTEIRA*\n\nEnvie o número do WhatsApp do usuário (apenas dígitos).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A7_IDS.WALLET_USER)) {
    const num = data.slice(A7_IDS.WALLET_USER.length);
    await showWalletUser(bot, chatId, num, editId);
    return true;
  }
  if (data.startsWith('a7_ws_add_') || data.startsWith('a7_ws_rem_') ||
      data.startsWith('a7_ws_addb_') || data.startsWith('a7_ws_remb_')) {
    // Delega ao admin_02 para adicionar/remover (mesma lógica, mesma fonte)
    const map = {
      'a7_ws_add_': { cb: admin02.A2_IDS.ADD_SALDO_PREFIX, action: 'add_saldo' },
      'a7_ws_rem_': { cb: admin02.A2_IDS.REM_SALDO_PREFIX, action: 'rem_saldo' },
      'a7_ws_addb_': { cb: admin02.A2_IDS.ADD_BONUS_PREFIX, action: 'add_bonus' },
      'a7_ws_remb_': { cb: admin02.A2_IDS.REM_BONUS_PREFIX, action: 'rem_bonus' },
    };
    for (const [prefix, info] of Object.entries(map)) {
      if (data.startsWith(prefix)) {
        const num = data.slice(prefix.length);
        const syntheticQuery = {
          ...query,
          data: `${info.cb}${num}`,
        };
        return await admin02.onCallback(bot, syntheticQuery, admin);
      }
    }
    return true;
  }

  // ─── Bônus
  if (data === A7_IDS.BONUS_LIST) {
    const tiers = await listBonusTiers();
    const lines = ['🎁 *BÔNUS DE RECARGA*', ''];
    if (tiers.length === 0) lines.push('_Nenhuma faixa configurada._');
    else {
      for (const t of tiers) {
        const st = t.active ? '🟢' : '🟡';
        const typeLbl = t.bonus_type === 'percent' ? `${t.bonus_value}%` : fmtBRL(t.bonus_value);
        const range = t.max_amount ? `${fmtBRL(t.min_amount)} – ${fmtBRL(t.max_amount)}` : `≥ ${fmtBRL(t.min_amount)}`;
        lines.push(`${st} ${range} → *${typeLbl}*`);
        lines.push(`🆔 \`${t.id}\``, '');
      }
    }
    const kb = [[{ text: '➕ Nova Faixa', callback_data: A7_IDS.BONUS_NEW }]];
    for (const t of tiers) {
      kb.push([{ text: `✏️ ${truncate(t.id, 20)}`, callback_data: A7_IDS.BONUS_EDIT + t.id }]);
    }
    kb.push([{ text: '🔄 Processar Bônus Pendentes', callback_data: A7_IDS.BONUS_SCAN }]);
    kb.push([{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }]);
    await sendOrEdit(bot, chatId, editId, lines.join('\n'), { inline_keyboard: kb });
    return true;
  }
  if (data === A7_IDS.BONUS_NEW) {
    await setState(tgId, { action: 'bonus_wizard', step: 'min', data: {} });
    await sendOrEdit(bot, chatId, editId,
      '➕ *NOVA FAIXA DE BÔNUS — ETAPA 1/4*\n\nEnvie o *valor mínimo* da faixa em reais (ex.: `10`).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A7_IDS.BONUS_EDIT)) {
    const tid = data.slice(A7_IDS.BONUS_EDIT.length);
    const t = await getBonusTier(tid);
    if (!t) { await bot.sendMessage(chatId, '❌ Faixa não encontrada.'); return true; }
    const typeLbl = t.bonus_type === 'percent' ? `${t.bonus_value}%` : fmtBRL(t.bonus_value);
    const lines = [
      '🎁 *FAIXA DE BÔNUS*',
      '',
      `🆔 \`${t.id}\``,
      `💰 Faixa: ${t.max_amount ? `${fmtBRL(t.min_amount)} – ${fmtBRL(t.max_amount)}` : `≥ ${fmtBRL(t.min_amount)}`}`,
      `🎁 Bônus: *${typeLbl}*`,
      `🟢 Ativa: ${t.active ? '✅' : '❌'}`,
    ].join('\n');
    const kb = [
      [{ text: t.active ? '🟡 Desativar' : '🟢 Ativar', callback_data: A7_IDS.BONUS_TOGGLE + tid }],
      [{ text: '✏️ Editar Valor', callback_data: A7_IDS.BONUS_EDIT + tid + '_v' }],
      [{ text: '🗑️ Excluir', callback_data: A7_IDS.BONUS_DEL + tid }],
      [{ text: '⬅️ Voltar', callback_data: A7_IDS.BONUS_LIST }],
    ];
    await sendOrEdit(bot, chatId, editId, lines, { inline_keyboard: kb });
    return true;
  }
  if (data.startsWith(A7_IDS.BONUS_TOGGLE)) {
    const tid = data.slice(A7_IDS.BONUS_TOGGLE.length);
    const t = await getBonusTier(tid);
    if (t) {
      await updateBonusTier(tid, { active: !t.active }, admin);
      await bot.sendMessage(chatId, '✅ Atualizado.');
    }
    await bot.sendMessage(chatId, '↩️ Use o menu para continuar.', {
      reply_markup: {
        inline_keyboard: [[{ text: '🎁 Faixas de Bônus', callback_data: A7_IDS.BONUS_LIST }]],
      },
    });
    return true;
  }
  if (data.startsWith(A7_IDS.BONUS_DEL)) {
    const tid = data.slice(A7_IDS.BONUS_DEL.length);
    const r = await deleteBonusTier(tid, admin);
    await bot.sendMessage(chatId, r.ok ? '✅ Faixa excluída.' : `❌ ${r.error}`);
    await bot.sendMessage(chatId, '↩️ Continuar:', {
      reply_markup: {
        inline_keyboard: [[{ text: '🎁 Faixas de Bônus', callback_data: A7_IDS.BONUS_LIST }]],
      },
    });
    return true;
  }
  if (data === A7_IDS.BONUS_SCAN) {
    await bot.sendMessage(chatId, '🔄 Processando bônus pendentes...');
    const res = await processPendingBonusGrants(admin);
    await bot.sendMessage(
      chatId,
      `✅ *Processamento concluído*\n\n🎁 Concedidos: *${res.granted}*\n⏭️ Ignorados: *${res.skipped}*\n❌ Falhas: *${res.failures.length}*`,
      { parse_mode: 'Markdown' }
    );
    return true;
  }

  // ─── Gerar PIX
  if (data.startsWith(A7_IDS.GEN_LIST)) {
    await sendOrEdit(bot, chatId, editId,
      '➕ *GERAR PIX PARA USUÁRIO*\n\nEnvie o número do WhatsApp (apenas dígitos).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    await setState(tgId, { action: 'gen_pix_search' });
    return true;
  }

  // ─── Refunds
  if (data === A7_IDS.REFUND_LIST) {
    const r = await listRefunds();
    const lines = ['💸 *REEMBOLSOS*', ''];
    if (r.length === 0) lines.push('_Nenhuma solicitação registrada._');
    else {
      for (const ref of r) {
        lines.push(
          `🆔 \`${ref.id}\``,
          `👤 \`${bareNumber(ref.jid)}\`  •  💰 ${fmtBRL(ref.amount)}`,
          `📌 Status: *${ref.status}*`,
          `📅 ${fmtDate(ref.created_at)}`,
          ''
        );
      }
    }
    lines.push('');
    lines.push('_⚠️ Reembolsos externos via Mercado Pago exigem ação manual no painel do MP (não automatizado)._');

    await sendOrEdit(bot, chatId, editId, lines.join('\n'), {
      inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }]],
    });
    return true;
  }

  // ─── Histórico
  if (data === A7_IDS.HIST_SEARCH) {
    await setState(tgId, { action: 'hist_search' });
    await sendOrEdit(bot, chatId, editId,
      '🧾 *HISTÓRICO FINANCEIRO*\n\nEnvie o número do usuário (apenas dígitos).',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A7_IDS.HIST_USER)) {
    const num = data.slice(A7_IDS.HIST_USER.length);
    const jid = `${num}@s.whatsapp.net`;
    const hist = await getUserFinancialHistory(jid, 40);
    const lines = [`🧾 *HISTÓRICO — ${num}*`, ''];
    if (hist.length === 0) lines.push('_Nenhuma movimentação registrada._');
    else {
      for (const h of hist) {
        const ic = h.amount >= 0 ? '➕' : '➖';
        lines.push(`${ic} ${fmtDate(h.created_at)} — ${h.operation_type}`);
        lines.push(`   ${fmtBRL(Math.abs(h.amount))}${h.description ? ' — ' + truncate(h.description, 40) : ''}`);
      }
    }
    await sendOrEdit(bot, chatId, editId, lines.join('\n'), {
      inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }]],
    });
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

  // MP edit
  if (state.action === 'mp_edit') {
    await setMpConfig(state.field, text);
    await clearState(tgId);
    await logAction(admin, 'mp_config_edit', state.field, { field: state.field });
    await bot.sendMessage(chatId,
      `✅ Configuração salva (banco).\n\n⚠️ Para o Módulo 2 usar a nova credencial, defina *PIX_PROVIDER*, *PIX_API_KEY* e *PIX_API_URL* nas variáveis de ambiente do Render e reinicie o serviço.`,
      { parse_mode: 'Markdown' }
    );
    await showMpConfig(bot, chatId);
    return true;
  }

  // PIX edit
  if (state.action === 'pix_edit') {
    if (state.field === 'fixedAmounts') {
      const arr = text.split(',').map((s) => parsePrice(s.trim())).filter((v) => v !== null && v > 0);
      if (arr.length === 0) {
        await bot.sendMessage(chatId, '⚠️ Envie valores separados por vírgula (ex.: 5,10,20).');
        return true;
      }
      await updateM2RootConfig({ fixedAmounts: arr });
      await bot.sendMessage(chatId, `✅ Valores fixos atualizados: ${arr.map(fmtBRL).join(', ')}`);
    } else if (state.field === 'range') {
      const [a, b] = text.split(',').map((s) => parsePrice(s.trim()));
      if (a === null || b === null || a >= b) {
        await bot.sendMessage(chatId, '⚠️ Envie `min,max` (ex.: `5,500`). min < max.');
        return true;
      }
      await updateM2RootConfig({ minAmount: a, maxAmount: b });
      await bot.sendMessage(chatId, `✅ Faixa atualizada: ${fmtBRL(a)} – ${fmtBRL(b)}`);
    } else if (state.field === 'pixExpirationSeconds') {
      const n = parseInt(text, 10);
      if (!Number.isFinite(n) || n < 60 || n > 3600) {
        await bot.sendMessage(chatId, '⚠️ Envie segundos entre 60 e 3600.');
        return true;
      }
      await updateM2RootConfig({ pixExpirationSeconds: n });
      await bot.sendMessage(chatId, `✅ Expiração: ${n}s`);
    }
    await clearState(tgId);
    await logAction(admin, 'pix_config_edit', state.field, { field: state.field });
    await showPixConfig(bot, chatId);
    return true;
  }

  // Payment search
  if (state.action === 'payment_search') {
    await clearState(tgId);
    const q = `%${text}%`;
    const r = await getPool().query(
      `SELECT * FROM m2_payments WHERE id ILIKE $1 OR jid ILIKE $1 OR provider_payment_id ILIKE $1 OR provider_txid ILIKE $1
       ORDER BY created_at DESC LIMIT 10`,
      [q]
    );
    if (r.rows.length === 0) {
      await bot.sendMessage(chatId, '📭 Nenhum pagamento encontrado.');
      return true;
    }
    const kb = r.rows.map((p) => [{
      text: `${p.status === 'paid' ? '✅' : p.status === 'pending' ? '⏳' : '❌'} ${fmtBRL(p.amount)} — ${truncate(p.jid, 20)}`,
      callback_data: A7_IDS.PAY_VIEW + p.id,
    }]);
    await bot.sendMessage(chatId, `🔎 *${r.rows.length} resultado(s):*`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: kb },
    });
    return true;
  }

  // Wallet search
  if (state.action === 'wallet_search') {
    const num = text.replace(/\D/g, '');
    if (num.length < 8) {
      await bot.sendMessage(chatId, '⚠️ Número inválido.');
      return true;
    }
    await clearState(tgId);
    await showWalletUser(bot, chatId, num, null);
    return true;
  }

  // Hist search
  if (state.action === 'hist_search') {
    const num = text.replace(/\D/g, '');
    if (num.length < 8) { await bot.sendMessage(chatId, '⚠️ Número inválido.'); return true; }
    await clearState(tgId);
    const jid = `${num}@s.whatsapp.net`;
    const hist = await getUserFinancialHistory(jid, 40);
    const lines = [`🧾 *HISTÓRICO — ${num}*`, ''];
    if (hist.length === 0) lines.push('_Nenhuma movimentação registrada._');
    else {
      for (const h of hist) {
        const ic = h.amount >= 0 ? '➕' : '➖';
        lines.push(`${ic} ${fmtDate(h.created_at)} — ${h.operation_type}`);
        lines.push(`   ${fmtBRL(Math.abs(h.amount))}${h.description ? ' — ' + truncate(h.description, 40) : ''}`);
      }
    }
    await bot.sendMessage(chatId, lines.join('\n'), {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A7_IDS.MENU }]] },
    });
    return true;
  }

  // Bonus wizard
  if (state.action === 'bonus_wizard') {
    const d = { ...(state.data || {}) };
    if (state.step === 'min') {
      const v = parsePrice(text);
      if (v === null || v <= 0) { await bot.sendMessage(chatId, '⚠️ Valor inválido.'); return true; }
      d.min_amount = v;
      await setState(tgId, { action: 'bonus_wizard', step: 'max', data: d });
      await bot.sendMessage(chatId, '📊 *Etapa 2/4 — Valor máximo*\n\nEnvie o valor máximo (ou /sem-max).', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '⏭️ Sem máximo', callback_data: A7_IDS.SKIP }]] },
      });
      return true;
    }
    if (state.step === 'max') {
      if (text.toLowerCase() === '/sem-max') d.max_amount = null;
      else {
        const v = parsePrice(text);
        if (v === null || v < d.min_amount) { await bot.sendMessage(chatId, '⚠️ Valor inválido.'); return true; }
        d.max_amount = v;
      }
      await setState(tgId, { action: 'bonus_wizard', step: 'type', data: d });
      await bot.sendMessage(chatId, '🎁 *Etapa 3/4 — Tipo de bônus*\n\nEnvie `percent` ou `fixed`.', {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '% Percentual', callback_data: 'a7_bs_percent' },
            { text: '💵 Fixo', callback_data: 'a7_bs_fixed' },
          ]],
        },
      });
      return true;
    }
    if (state.step === 'value') {
      const v = parsePrice(text);
      if (v === null || v <= 0) { await bot.sendMessage(chatId, '⚠️ Valor inválido.'); return true; }
      d.bonus_value = v;
      const res = await createBonusTier({
        min_amount: d.min_amount,
        max_amount: d.max_amount,
        bonus_type: d.bonus_type,
        bonus_value: d.bonus_value,
      }, admin);
      await clearState(tgId);
      if (res.ok) {
        await bot.sendMessage(chatId, '✅ Faixa criada.');
        await bot.sendMessage(chatId, '↩️ Continuar:', {
          reply_markup: { inline_keyboard: [[{ text: '🎁 Faixas de Bônus', callback_data: A7_IDS.BONUS_LIST }]] },
        });
      } else {
        await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
      }
      return true;
    }
    return true;
  }

  // Gen PIX flow
  if (state.action === 'gen_pix_search') {
    const num = text.replace(/\D/g, '');
    if (num.length < 8) { await bot.sendMessage(chatId, '⚠️ Número inválido.'); return true; }
    await setState(tgId, { action: 'gen_pix_amount', user_num: num });
    await bot.sendMessage(chatId, '💰 *Etapa 2/2 — Valor*\n\nEnvie o valor do PIX em reais (ex.: `50`).', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A7_IDS.CANCEL }]] },
    });
    return true;
  }
  if (state.action === 'gen_pix_amount') {
    const amount = parsePrice(text);
    if (amount === null || amount < 1) { await bot.sendMessage(chatId, '⚠️ Valor inválido.'); return true; }
    await bot.sendMessage(chatId, '⏳ Gerando PIX...');
    const res = await generatePixForUser(state.user_num, amount, admin);
    await clearState(tgId);
    if (!res.ok) {
      await bot.sendMessage(chatId, `❌ Falha: ${res.error}`);
      return true;
    }
    const p = res.payment;
    await bot.sendMessage(chatId,
      `✅ *PIX gerado*\n\n🆔 \`${p.id}\`\n👤 \`${state.user_num}\`\n💰 *${fmtBRL(p.amount)}*\n\n🔑 Código PIX:\n\`${p.pix_code}\``,
      { parse_mode: 'Markdown' }
    );
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// BOOTSTRAP — chamadas extras
// ═══════════════════════════════════════════════════════════════════════════

// Handler para botões de skip do wizard de bônus
async function handleBonusSkip(bot, query, admin) {
  const chatId = query.message.chat.id;
  const tgId = query.from.id;
  try { await bot.answerCallbackQuery(query.id); } catch { /* ignore */ }
  const state = await getState(tgId);
  if (!state || state.action !== 'bonus_wizard') return true;
  const d = { ...(state.data || {}) };
  if (state.step === 'max') {
    d.max_amount = null;
    await setState(tgId, { action: 'bonus_wizard', step: 'type', data: d });
    await bot.sendMessage(chatId, '🎁 *Etapa 3/4 — Tipo de bônus*\n\nEnvie `percent` ou `fixed`.', {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[
          { text: '% Percentual', callback_data: 'a7_bs_percent' },
          { text: '💵 Fixo', callback_data: 'a7_bs_fixed' },
        ]],
      },
    });
  }
  return true;
}

async function handleBonusTypeSelect(bot, query, admin, type) {
  const chatId = query.message.chat.id;
  const tgId = query.from.id;
  try { await bot.answerCallbackQuery(query.id); } catch { /* ignore */ }
  const state = await getState(tgId);
  if (!state || state.action !== 'bonus_wizard') return true;
  const d = { ...(state.data || {}), bonus_type: type };
  await setState(tgId, { action: 'bonus_wizard', step: 'value', data: d });
  await bot.sendMessage(chatId,
    `🎁 *Etapa 4/4 — Valor do bônus*\n\nEnvie o valor (${type === 'percent' ? 'percentual, ex.: 10 para 10%' : 'fixo, ex.: 5'}).`,
    { parse_mode: 'Markdown' }
  );
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
// WRAPPER — intercepta callbacks extras
// ═══════════════════════════════════════════════════════════════════════════

const _origOnCallback = onCallback;
async function onCallbackWrapped(bot, query, admin) {
  const d = query.data || '';
  if (d === A7_IDS.SKIP) return await handleBonusSkip(bot, query, admin);
  if (d === 'a7_bs_percent') return await handleBonusTypeSelect(bot, query, admin, 'percent');
  if (d === 'a7_bs_fixed') return await handleBonusTypeSelect(bot, query, admin, 'fixed');
  return await _origOnCallback(bot, query, admin);
}

// ═══════════════════════════════════════════════════════════════════════════
// CICLO DE VIDA
// ═══════════════════════════════════════════════════════════════════════════

let _initialized = false;
let _bonusScanner = null;

async function init() {
  if (_initialized) return;
  await initSchema();
  if (!_bonusScanner) {
    _bonusScanner = setInterval(() => {
      processPendingBonusGrants().catch((err) =>
        console.error('[ADMIN7] Bonus scanner:', err.message)
      );
    }, 5 * 60 * 1000);
  }
  _initialized = true;
  console.log('[ADMIN7] Módulo 7 (Pagamentos e Carteira) inicializado.');
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

module.exports = {
  A7_IDS,
  init,
  onCallback: onCallbackWrapped,
  onMessage,

  // Dashboard
  getDashboard,

  // MP config
  getMpConfig,
  setMpConfig,
  getEffectiveMp,

  // PIX config
  getM2RootConfig,
  updateM2RootConfig,

  // Payments
  listPayments,

  // Bonus
  listBonusTiers,
  getBonusTier,
  createBonusTier,
  updateBonusTier,
  deleteBonusTier,
  calculateBonusForAmount,
  processPendingBonusGrants,

  // Generate PIX
  generatePixForUser,

  // Wallet
  getUserFinancialHistory,

  // Utils
  fmtBRL,
  fmtDate,
  escMd,
};

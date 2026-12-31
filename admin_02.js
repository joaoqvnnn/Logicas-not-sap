'use strict';

// ============================================================================
// MÓDULO 2 — PAINEL ADMINISTRADOR — GERENCIAMENTO DE USUÁRIOS
// Dependências: pg, crypto (nativo)
// Integração: admin_01.js (verificação de admin/permissões/estado)
//             membro_09.js (transaction opcional — fallback para pool direto)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');

const admin01 = require('./admin_01');

// ----------------------------------------------------------------------------
// BANCO DE DADOS
// ----------------------------------------------------------------------------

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
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_prev_access BOOLEAN;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_reason TEXT;
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES DE CALLBACK
// ----------------------------------------------------------------------------

const A2_IDS = {
  MENU: 'adm_2',
  SEARCH: 'a2_search',
  LIST_PREFIX: 'a2_list_',
  BANNED_PREFIX: 'a2_banned_',
  ACTIVE_PREFIX: 'a2_active_',
  STATS: 'a2_stats',
  USER_PREFIX: 'a2_u_',
  HIST_PREFIX: 'a2_hist_',
  ADD_SALDO_PREFIX: 'a2_adds_',
  REM_SALDO_PREFIX: 'a2_rems_',
  ADD_BONUS_PREFIX: 'a2_addb_',
  REM_BONUS_PREFIX: 'a2_remb_',
  ADD_COMM_PREFIX: 'a2_addc_',
  REM_COMM_PREFIX: 'a2_remc_',
  BAN_PREFIX: 'a2_ban_',
  UNBAN_PREFIX: 'a2_unban_',
  CONFIRM: 'a2_ok',
  CANCEL: 'a2_no',
  BACK_USER_PREFIX: 'a2_u_',
  SEARCH_AGAIN: 'a2_search',
};

const PERM_ACCESS = 'users';

const PAGE_SIZE = 8;

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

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

function escapeMd(s) {
  if (s === null || s === undefined) return '-';
  return String(s).replace(/([_*\[\]()`])/g, '\\$1');
}

function bareNumber(jid) {
  if (!jid) return '';
  const m = String(jid).match(/^(\d+)/);
  return m ? m[1] : '';
}

function parseAmount(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\s/g, '').replace(/[Rr]\$/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function generateFHId() {
  return `fh_adm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

// ----------------------------------------------------------------------------
// ACESSO A DADOS
// ----------------------------------------------------------------------------

async function getUser(jid) {
  const db = getPool();
  const res = await db.query(
    `SELECT jid, push_name, access_granted, welcome_sent, balance, bonus_balance,
            role, referrer, commission_percent, banned, banned_at, banned_reason,
            created_at, updated_at
     FROM users WHERE jid = $1`,
    [jid]
  );
  return res.rows[0] || null;
}

async function countReferrals(jid) {
  const db = getPool();
  try {
    const r = await db.query('SELECT COUNT(*)::int AS c FROM users WHERE referrer = $1', [jid]);
    return r.rows[0].c;
  } catch {
    return 0;
  }
}

async function countPurchases(jid) {
  const db = getPool();
  try {
    const r = await db.query('SELECT COUNT(*)::int AS c FROM m3_purchases WHERE jid = $1', [jid]);
    return r.rows[0].c;
  } catch {
    return 0;
  }
}

async function searchUsers(query, limit = 20) {
  const db = getPool();
  const q = `%${query}%`;
  const res = await db.query(
    `SELECT jid, push_name, balance, bonus_balance, banned, access_granted, created_at
     FROM users
     WHERE jid ILIKE $1 OR push_name ILIKE $1 OR CAST(jid AS TEXT) ILIKE $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [q, limit]
  );
  return res.rows;
}

async function listUsers({ page = 0, filter = 'all' } = {}) {
  const db = getPool();
  let where = '1=1';
  if (filter === 'banned') where = 'banned = TRUE';
  else if (filter === 'active') where = 'access_granted = TRUE AND COALESCE(banned, FALSE) = FALSE';

  const offset = page * PAGE_SIZE;
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM users WHERE ${where}`);
  const total = totalRes.rows[0].c;
  const rowsRes = await db.query(
    `SELECT jid, push_name, balance, bonus_balance, banned, access_granted, created_at
     FROM users WHERE ${where}
     ORDER BY created_at DESC
     LIMIT $1 OFFSET $2`,
    [PAGE_SIZE, offset]
  );
  return { rows: rowsRes.rows, total, page, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

async function getStats() {
  const db = getPool();
  const queries = [
    db.query('SELECT COUNT(*)::int AS c FROM users'),
    db.query('SELECT COUNT(*)::int AS c FROM users WHERE access_granted = TRUE AND COALESCE(banned,FALSE) = FALSE'),
    db.query('SELECT COUNT(*)::int AS c FROM users WHERE banned = TRUE'),
    db.query(`SELECT COUNT(*)::int AS c FROM users WHERE (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date`),
    db.query(`SELECT COUNT(*)::int AS c FROM users WHERE (created_at AT TIME ZONE 'America/Sao_Paulo') >= date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')`),
    db.query('SELECT COUNT(*)::int AS c FROM users WHERE balance > 0'),
    db.query('SELECT COUNT(*)::int AS c FROM users WHERE bonus_balance > 0'),
    db.query('SELECT COUNT(DISTINCT jid)::int AS c FROM m3_purchases WHERE jid IS NOT NULL'),
  ];
  const [total, active, banned, today, month, withBal, withBonus, withPurch] = await Promise.all(
    queries.map((q) => q.catch(() => ({ rows: [{ c: 0 }] })))
  );
  return {
    total: total.rows[0].c,
    active: active.rows[0].c,
    banned: banned.rows[0].c,
    newToday: today.rows[0].c,
    newMonth: month.rows[0].c,
    withBalance: withBal.rows[0].c,
    withBonus: withBonus.rows[0].c,
    withPurchases: withPurch.rows[0].c,
  };
}

async function getUserHistory(jid) {
  const db = getPool();
  const items = [];

  try {
    const p = await db.query(
      `SELECT id, amount, status, created_at, paid_at FROM m2_payments WHERE jid = $1 ORDER BY created_at DESC LIMIT 20`,
      [jid]
    );
    for (const r of p.rows) {
      items.push({
        date: r.paid_at || r.created_at,
        icon: r.status === 'paid' ? '✅' : r.status === 'pending' ? '⏳' : '❌',
        label: `PIX ${r.status} — ${fmtBRL(r.amount)}`,
        ref: r.id,
      });
    }
  } catch { /* ignore */ }

  try {
    const c = await db.query(
      `SELECT id, product_name, price_paid, status, created_at FROM m3_purchases WHERE jid = $1 ORDER BY created_at DESC LIMIT 20`,
      [jid]
    );
    for (const r of c.rows) {
      items.push({
        date: r.created_at,
        icon: r.status === 'cancelled' ? '❌' : '🛍️',
        label: `Compra: ${r.product_name} — ${fmtBRL(r.price_paid)} [${r.status}]`,
        ref: r.id,
      });
    }
  } catch { /* ignore */ }

  try {
    const h = await db.query(
      `SELECT operation_type, amount, description, created_at, metadata
       FROM financial_history WHERE jid = $1 AND reference_type = 'admin_manual'
       ORDER BY created_at DESC LIMIT 30`,
      [jid]
    );
    for (const r of h.rows) {
      items.push({
        date: r.created_at,
        icon: '⚙️',
        label: `Admin: ${r.operation_type} ${fmtBRL(Math.abs(r.amount))}${r.description ? ' — ' + r.description : ''}`,
        ref: r.operation_type,
      });
    }
  } catch { /* ignore */ }

  try {
    const b = await db.query(
      `SELECT amount, converted_at FROM m4_bonus_conversions WHERE jid = $1 ORDER BY converted_at DESC LIMIT 10`,
      [jid]
    );
    for (const r of b.rows) {
      items.push({
        date: r.converted_at,
        icon: '💎',
        label: `Conversão de bônus — ${fmtBRL(r.amount)}`,
        ref: 'bonus_conversion',
      });
    }
  } catch { /* ignore */ }

  try {
    const cc = await db.query(
      `SELECT amount, converted_at FROM m5_conversions WHERE jid = $1 ORDER BY converted_at DESC LIMIT 10`,
      [jid]
    );
    for (const r of cc.rows) {
      items.push({
        date: r.converted_at,
        icon: '💵',
        label: `Conversão de comissão — ${fmtBRL(r.amount)}`,
        ref: 'commission_conversion',
      });
    }
  } catch { /* ignore */ }

  try {
    const cm = await db.query(
      `SELECT amount, operation_type, created_at FROM m5_commissions WHERE indicador_jid = $1 ORDER BY created_at DESC LIMIT 10`,
      [jid]
    );
    for (const r of cm.rows) {
      items.push({
        date: r.created_at,
        icon: '🤝',
        label: `Comissão recebida — ${fmtBRL(r.amount)} (${r.operation_type})`,
        ref: 'commission_earned',
      });
    }
  } catch { /* ignore */ }

  items.sort((a, b) => new Date(b.date) - new Date(a.date));
  return items;
}

// ----------------------------------------------------------------------------
// TRANSAÇÕES FINANCEIRAS
// ----------------------------------------------------------------------------

async function adjustBalance(jid, amount, direction, admin, reason = null) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query('SELECT balance FROM users WHERE jid = $1 FOR UPDATE', [jid]);
    if (u.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'user_not_found' };
    }
    const before = Number(u.rows[0].balance || 0);
    const delta = direction === 'add' ? amount : -amount;
    const after = before + delta;
    if (direction === 'remove' && before < amount) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'insufficient_balance', before };
    }

    await client.query(
      'UPDATE users SET balance = $1, updated_at = NOW() WHERE jid = $2',
      [after, jid]
    );

    await client.query(
      `INSERT INTO financial_history
        (id, jid, operation_type, amount, balance_before, balance_after,
         reference_id, reference_type, description, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'admin_manual',$8,$9::jsonb,NOW())`,
      [
        generateFHId(),
        jid,
        direction === 'add' ? 'admin_add_saldo' : 'admin_remove_saldo',
        delta,
        before,
        after,
        String(admin.telegram_id),
        reason || `Ação manual do admin ${admin.name || admin.telegram_id}`,
        JSON.stringify({
          admin_telegram_id: admin.telegram_id,
          admin_name: admin.name,
          admin_username: admin.username,
          reason,
        }),
      ]
    );

    await client.query('COMMIT');
    return { ok: true, before, after };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function adjustBonus(jid, amount, direction, admin, reason = null) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query(
      'SELECT bonus_balance FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (u.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'user_not_found' };
    }
    const before = Number(u.rows[0].bonus_balance || 0);
    const delta = direction === 'add' ? amount : -amount;
    const after = before + delta;
    if (direction === 'remove' && before < amount) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'insufficient_bonus', before };
    }

    await client.query(
      'UPDATE users SET bonus_balance = $1, updated_at = NOW() WHERE jid = $2',
      [after, jid]
    );

    await client.query(
      `INSERT INTO financial_history
        (id, jid, operation_type, amount, bonus_before, bonus_after,
         reference_id, reference_type, description, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'admin_manual',$8,$9::jsonb,NOW())`,
      [
        generateFHId(),
        jid,
        direction === 'add' ? 'admin_add_bonus' : 'admin_remove_bonus',
        delta,
        before,
        after,
        String(admin.telegram_id),
        reason || `Ação manual do admin ${admin.name || admin.telegram_id}`,
        JSON.stringify({
          admin_telegram_id: admin.telegram_id,
          admin_name: admin.name,
          admin_username: admin.username,
          reason,
        }),
      ]
    );

    await client.query('COMMIT');
    return { ok: true, before, after };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function adjustCommission(jid, amount, direction, admin, reason = null) {
  // Comissões são gerenciadas via bonus_balance (arquitetura unificada dos módulos member)
  return adjustBonus(jid, amount, direction, admin, reason);
}

async function banUser(jid, admin, reason = null) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query(
      'SELECT access_granted, banned FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (u.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'user_not_found' };
    }
    if (u.rows[0].banned) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'already_banned' };
    }

    await client.query(
      `UPDATE users
       SET banned_prev_access = access_granted,
           banned = TRUE,
           banned_at = NOW(),
           banned_reason = $2,
           access_granted = FALSE,
           updated_at = NOW()
       WHERE jid = $1`,
      [jid, reason]
    );

    await client.query('COMMIT');
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

async function unbanUser(jid, admin, reason = null) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query(
      'SELECT banned, banned_prev_access FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (u.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'user_not_found' };
    }
    if (!u.rows[0].banned) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'not_banned' };
    }

    const restore = u.rows[0].banned_prev_access === null
      ? true
      : u.rows[0].banned_prev_access === true;

    await client.query(
      `UPDATE users
       SET banned = FALSE,
           access_granted = $2,
           banned_prev_access = NULL,
           updated_at = NOW()
       WHERE jid = $1`,
      [jid, restore]
    );

    await client.query('COMMIT');
    return { ok: true, restored_access: restore };
  } catch (err) {
    await client.query('ROLLBACK');
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------------------------
// MENSAGENS
// ----------------------------------------------------------------------------

function buildMainMenuText() {
  return [
    '👥 *GERENCIAMENTO DE USUÁRIOS*',
    '',
    'Selecione uma operação para administrar os clientes cadastrados.',
  ].join('\n');
}

function buildMainMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🔎 Pesquisar Usuário', callback_data: A2_IDS.SEARCH }],
      [{ text: '👥 Listar Usuários', callback_data: `${A2_IDS.LIST_PREFIX}0` }],
      [{ text: '🚫 Usuários Banidos', callback_data: `${A2_IDS.BANNED_PREFIX}0` }],
      [{ text: '🟢 Usuários Ativos', callback_data: `${A2_IDS.ACTIVE_PREFIX}0` }],
      [{ text: '📊 Estatísticas de Usuários', callback_data: A2_IDS.STATS }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
}

function buildUserProfileText(user, stats) {
  const statusLabel = user.banned
    ? '🚫 Banido'
    : user.access_granted
      ? '🟢 Ativo'
      : '🟡 Não liberado';
  return [
    '👤 *INFORMAÇÕES DO USUÁRIO*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `Nome: *${escapeMd(user.push_name || 'Sem nome')}*`,
    '',
    `Número: ${bareNumber(user.jid)}`,
    '',
    `ID: ${bareNumber(user.jid)}`,
    '',
    `Cadastro: ${fmtDate(user.created_at)}`,
    '',
    `Situação: ${statusLabel}`,
    '',
    `💰 Saldo: ${fmtBRL(user.balance)}`,
    `💎 Bônus: ${fmtBRL(user.bonus_balance)}`,
    `💵 Comissão: ${fmtBRL(user.bonus_balance)}`,
    '',
    `👥 Total de indicações: ${stats.referrals}`,
    `🛍️ Total de compras: ${stats.purchases}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
  ].join('\n');
}

function buildUserProfileKeyboard(num) {
  return {
    inline_keyboard: [
      [
        { text: '💰 Adicionar Saldo', callback_data: `${A2_IDS.ADD_SALDO_PREFIX}${num}` },
        { text: '➖ Remover Saldo', callback_data: `${A2_IDS.REM_SALDO_PREFIX}${num}` },
      ],
      [
        { text: '💎 Adicionar Bônus', callback_data: `${A2_IDS.ADD_BONUS_PREFIX}${num}` },
        { text: '➖ Remover Bônus', callback_data: `${A2_IDS.REM_BONUS_PREFIX}${num}` },
      ],
      [
        { text: '💵 Adicionar Comissão', callback_data: `${A2_IDS.ADD_COMM_PREFIX}${num}` },
        { text: '➖ Remover Comissão', callback_data: `${A2_IDS.REM_COMM_PREFIX}${num}` },
      ],
      [
        { text: '🚫 Banir Usuário', callback_data: `${A2_IDS.BAN_PREFIX}${num}` },
        { text: '🟢 Desbanir Usuário', callback_data: `${A2_IDS.UNBAN_PREFIX}${num}` },
      ],
      [
        { text: '📋 Histórico', callback_data: `${A2_IDS.HIST_PREFIX}${num}` },
        { text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME },
      ],
    ],
  };
}

// ----------------------------------------------------------------------------
// TELAS
// ----------------------------------------------------------------------------

async function showMenu(bot, chatId, editMessageId = null) {
  const text = buildMainMenuText();
  const kb = buildMainMenuKeyboard();
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

async function showUserProfile(bot, chatId, num, editMessageId = null) {
  const jid = `${num}@s.whatsapp.net`;
  const user = await getUser(jid);
  if (!user) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  const stats = {
    referrals: await countReferrals(jid),
    purchases: await countPurchases(jid),
  };
  await sendOrEdit(
    bot,
    chatId,
    editMessageId,
    buildUserProfileText(user, stats),
    buildUserProfileKeyboard(num)
  );
}

async function sendOrEdit(bot, chatId, editMessageId, text, keyboard) {
  const opts = {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
    disable_web_page_preview: true,
  };
  if (editMessageId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: editMessageId, ...opts });
      return;
    } catch (err) {
      const m = String(err.message || '');
      if (m.includes('message is not modified')) return;
    }
  }
  await bot.sendMessage(chatId, text, opts);
}

// ----------------------------------------------------------------------------
// LISTAGEM PAGINADA
// ----------------------------------------------------------------------------

async function showList(bot, chatId, page, filter, editMessageId = null) {
  const { rows, total, totalPages } = await listUsers({ page, filter });
  if (rows.length === 0) {
    await bot.sendMessage(chatId, '📭 Nenhum usuário encontrado.');
    return;
  }
  const titleMap = {
    all: '👥 LISTA DE USUÁRIOS',
    banned: '🚫 USUÁRIOS BANIDOS',
    active: '🟢 USUÁRIOS ATIVOS',
  };
  const title = titleMap[filter] || titleMap.all;
  const lines = [`${title}`, ``, `Página ${page + 1} de ${totalPages} — Total: ${total}`, ``];
  const kb = [];
  for (const u of rows) {
    const status = u.banned ? '🚫' : u.access_granted ? '🟢' : '🟡';
    const num = bareNumber(u.jid);
    lines.push(
      `${status} *${escapeMd(u.push_name || 'Sem nome')}*`,
      `📱 ${num} — 💰 ${fmtBRL(u.balance)} — 💎 ${fmtBRL(u.bonus_balance)}`,
      ``
    );
    kb.push([
      { text: `👤 ${u.push_name || num}`, callback_data: `${A2_IDS.USER_PREFIX}${num}` },
    ]);
  }
  // Navegação
  const nav = [];
  if (page > 0) {
    const prefix = filter === 'banned' ? A2_IDS.BANNED_PREFIX : filter === 'active' ? A2_IDS.ACTIVE_PREFIX : A2_IDS.LIST_PREFIX;
    nav.push({ text: '⬅️ Anterior', callback_data: `${prefix}${page - 1}` });
  }
  if (page < totalPages - 1) {
    const prefix = filter === 'banned' ? A2_IDS.BANNED_PREFIX : filter === 'active' ? A2_IDS.ACTIVE_PREFIX : A2_IDS.LIST_PREFIX;
    nav.push({ text: '➡️ Próxima', callback_data: `${prefix}${page + 1}` });
  }
  if (nav.length > 0) kb.push(nav);
  kb.push([{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }]);

  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ----------------------------------------------------------------------------
// ESTATÍSTICAS
// ----------------------------------------------------------------------------

async function showStats(bot, chatId, editMessageId = null) {
  const s = await getStats();
  const text = [
    '📊 *ESTATÍSTICAS DE USUÁRIOS*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `👥 Total de usuários: *${s.total}*`,
    `🟢 Usuários ativos: *${s.active}*`,
    `🚫 Usuários banidos: *${s.banned}*`,
    '',
    `🆕 Novos hoje: *${s.newToday}*`,
    `📅 Novos no mês: *${s.newMonth}*`,
    '',
    `💰 Com saldo: *${s.withBalance}*`,
    `💎 Com bônus: *${s.withBonus}*`,
    `🛍️ Com compras: *${s.withPurchases}*`,
    '',
    '━━━━━━━━━━━━━━━━━━',
  ].join('\n');
  const kb = {
    inline_keyboard: [[{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }]],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

// ----------------------------------------------------------------------------
// HISTÓRICO
// ----------------------------------------------------------------------------

async function showHistory(bot, chatId, num, editMessageId = null) {
  const jid = `${num}@s.whatsapp.net`;
  const user = await getUser(jid);
  if (!user) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  const items = await getUserHistory(jid);
  const lines = [
    `📋 *HISTÓRICO — ${escapeMd(user.push_name || num)}*`,
    '',
    `📱 ${num}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
  ];
  if (items.length === 0) {
    lines.push('📭 *Nenhuma operação registrada.*');
  } else {
    const shown = items.slice(0, 30);
    for (const it of shown) {
      lines.push(`${it.icon} ${fmtDate(it.date)}`);
      lines.push(`   ${escapeMd(it.label)}`);
    }
    if (items.length > 30) {
      lines.push('', `_Exibindo 30 de ${items.length} operações._`);
    }
  }
  lines.push('', '━━━━━━━━━━━━━━━━━━');
  const kb = {
    inline_keyboard: [
      [{ text: '👤 Voltar ao Perfil', callback_data: `${A2_IDS.USER_PREFIX}${num}` }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), kb);
}

// ----------------------------------------------------------------------------
// GERENCIAMENTO DE ESTADO (via admin_01)
// ----------------------------------------------------------------------------

async function setState(telegramId, data) {
  await admin01.setAdminState(telegramId, 2, data);
}

async function clearState(telegramId) {
  await admin01.clearAdminState(telegramId);
}

async function getStateData(telegramId) {
  const st = await admin01.getAdminState(telegramId);
  if (!st || st.module !== 2) return {};
  return st.data || {};
}

// ----------------------------------------------------------------------------
// FLUXO: PESQUISA
// ----------------------------------------------------------------------------

async function startSearch(bot, chatId, admin, editMessageId) {
  await setState(admin.telegram_id, { action: 'awaiting_search' });
  const text = [
    '🔎 *PESQUISAR USUÁRIO*',
    '',
    'Envie o número do WhatsApp, ID ou nome do usuário que deseja localizar.',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '❌ Cancelar', callback_data: A2_IDS.CANCEL }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

async function handleSearchText(bot, chatId, admin, query) {
  const results = await searchUsers(query, 15);
  await clearState(admin.telegram_id);
  if (results.length === 0) {
    const text = `❌ Nenhum usuário encontrado para *${escapeMd(query)}*.`;
    const kb = {
      inline_keyboard: [
        [{ text: '🔎 Pesquisar Novamente', callback_data: A2_IDS.SEARCH }],
        [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
      ],
    };
    await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: kb });
    return;
  }
  const lines = [`🔎 *Resultados para:* ${escapeMd(query)}`, '', `Encontrados: ${results.length}`, ''];
  const kb = [];
  for (const u of results) {
    const status = u.banned ? '🚫' : u.access_granted ? '🟢' : '🟡';
    lines.push(`${status} *${escapeMd(u.push_name || 'Sem nome')}* — ${bareNumber(u.jid)}`);
    kb.push([
      {
        text: `${status} ${u.push_name || bareNumber(u.jid)}`,
        callback_data: `${A2_IDS.USER_PREFIX}${bareNumber(u.jid)}`,
      },
    ]);
  }
  kb.push([{ text: '🔎 Nova Pesquisa', callback_data: A2_IDS.SEARCH }]);
  kb.push([{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }]);
  await bot.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: kb },
  });
}

// ----------------------------------------------------------------------------
// FLUXO: AÇÃO FINANCEIRA
// ----------------------------------------------------------------------------

async function startFinancialAction(bot, chatId, admin, actionType, num, editMessageId) {
  const jid = `${num}@s.whatsapp.net`;
  const user = await getUser(jid);
  if (!user) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  const labels = {
    add_saldo: { title: '💰 ADICIONAR SALDO', desc: 'Informe o valor que deseja adicionar à carteira do usuário.' },
    rem_saldo: { title: '💰 REMOVER SALDO', desc: 'Informe o valor que deseja retirar da carteira do usuário.' },
    add_bonus: { title: '💎 ADICIONAR BÔNUS', desc: 'Informe o valor de bônus que deseja adicionar ao usuário.' },
    rem_bonus: { title: '💎 REMOVER BÔNUS', desc: 'Informe o valor de bônus que deseja remover do usuário.' },
    add_comm: { title: '💵 ADICIONAR COMISSÃO', desc: 'Informe o valor da comissão que deseja adicionar ao usuário.' },
    rem_comm: { title: '💵 REMOVER COMISSÃO', desc: 'Informe o valor que deseja remover da comissão do usuário.' },
  };
  const lbl = labels[actionType];
  await setState(admin.telegram_id, {
    action: 'awaiting_amount',
    action_type: actionType,
    user_jid: jid,
    user_num: num,
    user_name: user.push_name || num,
  });
  const text = [
    lbl.title,
    '',
    `👤 Usuário: *${escapeMd(user.push_name || num)}*`,
    '',
    lbl.desc,
    '',
    '⏳ Aguardando sua resposta...',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '❌ Cancelar', callback_data: A2_IDS.CANCEL }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

async function handleAmountText(bot, chatId, admin, text) {
  const state = await getStateData(admin.telegram_id);
  const amount = parseAmount(text);
  if (amount === null) {
    await bot.sendMessage(
      chatId,
      '⚠️ Valor inválido. Envie um número positivo com até 2 casas decimais (ex.: 50 ou 50.00) ou use /cancelar.'
    );
    return;
  }
  if (amount > 100000) {
    await bot.sendMessage(chatId, '⚠️ Valor muito alto. Informe um valor menor.');
    return;
  }
  // Revalida saldo/bônus se for remoção
  const user = await getUser(state.user_jid);
  if (!user) {
    await clearState(admin.telegram_id);
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  if (state.action_type === 'rem_saldo' && Number(user.balance) < amount) {
    await bot.sendMessage(
      chatId,
      `⚠️ Saldo insuficiente. O usuário possui apenas ${fmtBRL(user.balance)}.`
    );
    return;
  }
  if ((state.action_type === 'rem_bonus' || state.action_type === 'rem_comm') && Number(user.bonus_balance) < amount) {
    await bot.sendMessage(
      chatId,
      `⚠️ Bônus insuficiente. O usuário possui apenas ${fmtBRL(user.bonus_balance)}.`
    );
    return;
  }

  await setState(admin.telegram_id, {
    ...state,
    action: 'confirming',
    amount,
    reason: null,
  });

  const labels = {
    add_saldo: 'Adicionar saldo',
    rem_saldo: 'Remover saldo',
    add_bonus: 'Adicionar bônus',
    rem_bonus: 'Remover bônus',
    add_comm: 'Adicionar comissão',
    rem_comm: 'Remover comissão',
  };
  const confirmText = [
    '⚠️ *CONFIRMAR OPERAÇÃO*',
    '',
    `👤 Usuário: *${escapeMd(state.user_name)}*`,
    `📱 Número: ${state.user_num}`,
    '',
    `⚙️ Ação: ${labels[state.action_type]}`,
    `💰 Valor: *${fmtBRL(amount)}*`,
    '',
    'Você pode enviar um texto para adicionar um motivo opcional.',
    '',
    'Confirmar a operação?',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [
        { text: '✅ Confirmar', callback_data: A2_IDS.CONFIRM },
        { text: '❌ Cancelar', callback_data: A2_IDS.CANCEL },
      ],
    ],
  };
  await bot.sendMessage(chatId, confirmText, { parse_mode: 'Markdown', reply_markup: kb });
}

async function executeConfirmedFinancialAction(bot, chatId, admin) {
  const state = await getStateData(admin.telegram_id);
  if (state.action !== 'confirming' || !state.user_jid || !state.amount) {
    await bot.sendMessage(chatId, '⚠️ Nenhuma operação pendente.');
    return;
  }
  const { action_type, user_jid, user_num, user_name, amount, reason } = state;

  let result;
  if (action_type === 'add_saldo') {
    result = await adjustBalance(user_jid, amount, 'add', admin, reason);
  } else if (action_type === 'rem_saldo') {
    result = await adjustBalance(user_jid, amount, 'remove', admin, reason);
  } else if (action_type === 'add_bonus') {
    result = await adjustBonus(user_jid, amount, 'add', admin, reason);
  } else if (action_type === 'rem_bonus') {
    result = await adjustBonus(user_jid, amount, 'remove', admin, reason);
  } else if (action_type === 'add_comm') {
    result = await adjustCommission(user_jid, amount, 'add', admin, reason);
  } else if (action_type === 'rem_comm') {
    result = await adjustCommission(user_jid, amount, 'remove', admin, reason);
  } else {
    await bot.sendMessage(chatId, '⚠️ Ação desconhecida.');
    await clearState(admin.telegram_id);
    return;
  }

  await clearState(admin.telegram_id);

  if (!result.ok) {
    let errMsg = '❌ Falha ao executar a operação.';
    if (result.error === 'insufficient_balance') errMsg = `❌ Saldo insuficiente. Disponível: ${fmtBRL(result.before)}.`;
    else if (result.error === 'insufficient_bonus') errMsg = `❌ Bônus insuficiente. Disponível: ${fmtBRL(result.before)}.`;
    else if (result.error === 'user_not_found') errMsg = '❌ Usuário não encontrado.';
    await bot.sendMessage(chatId, errMsg);
    return;
  }

  await admin01.logAdminAction(admin.telegram_id, 'financial_adjust', {
    action_type,
    user_jid,
    amount,
    reason,
    before: result.before,
    after: result.after,
  });

  const successTexts = {
    add_saldo: [
      '✅ *SALDO ADICIONADO COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💰 Valor adicionado: *${fmtBRL(amount)}*`,
      `💵 Novo saldo: *${fmtBRL(result.after)}*`,
    ],
    rem_saldo: [
      '✅ *SALDO REMOVIDO COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💰 Valor removido: *${fmtBRL(amount)}*`,
      `💵 Saldo restante: *${fmtBRL(result.after)}*`,
    ],
    add_bonus: [
      '✅ *BÔNUS ADICIONADO COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💎 Bônus adicionado: *${fmtBRL(amount)}*`,
      `💎 Novo bônus: *${fmtBRL(result.after)}*`,
    ],
    rem_bonus: [
      '✅ *BÔNUS REMOVIDO COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💎 Bônus removido: *${fmtBRL(amount)}*`,
      `💎 Bônus restante: *${fmtBRL(result.after)}*`,
    ],
    add_comm: [
      '✅ *COMISSÃO ADICIONADA COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💵 Comissão adicionada: *${fmtBRL(amount)}*`,
      `💵 Nova comissão: *${fmtBRL(result.after)}*`,
    ],
    rem_comm: [
      '✅ *COMISSÃO REMOVIDA COM SUCESSO!*',
      '',
      `👤 Usuário: *${escapeMd(user_name)}*`,
      `💵 Comissão removida: *${fmtBRL(amount)}*`,
      `💵 Comissão restante: *${fmtBRL(result.after)}*`,
    ],
  };

  const text = (successTexts[action_type] || []).join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '👤 Voltar ao Perfil', callback_data: `${A2_IDS.USER_PREFIX}${user_num}` }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ----------------------------------------------------------------------------
// FLUXO: BAN / UNBAN
// ----------------------------------------------------------------------------

async function startBan(bot, chatId, admin, num, editMessageId) {
  const jid = `${num}@s.whatsapp.net`;
  const user = await getUser(jid);
  if (!user) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  if (user.banned) {
    await bot.sendMessage(chatId, '⚠️ Este usuário já está banido.');
    return;
  }
  await setState(admin.telegram_id, {
    action: 'confirming_ban',
    user_jid: jid,
    user_num: num,
    user_name: user.push_name || num,
    reason: null,
  });
  const text = [
    '🚫 *CONFIRMAR BANIMENTO*',
    '',
    `👤 Usuário: *${escapeMd(user.push_name || num)}*`,
    `📱 Número: ${num}`,
    '',
    'Você pode enviar um texto para adicionar um motivo opcional.',
    '',
    'Confirmar banimento?',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [
        { text: '✅ Confirmar Banimento', callback_data: A2_IDS.CONFIRM },
        { text: '❌ Cancelar', callback_data: A2_IDS.CANCEL },
      ],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

async function startUnban(bot, chatId, admin, num, editMessageId) {
  const jid = `${num}@s.whatsapp.net`;
  const user = await getUser(jid);
  if (!user) {
    await bot.sendMessage(chatId, '❌ Usuário não encontrado.');
    return;
  }
  if (!user.banned) {
    await bot.sendMessage(chatId, '⚠️ Este usuário não está banido.');
    return;
  }
  await setState(admin.telegram_id, {
    action: 'confirming_unban',
    user_jid: jid,
    user_num: num,
    user_name: user.push_name || num,
    reason: null,
  });
  const text = [
    '🟢 *CONFIRMAR DESBANIMENTO*',
    '',
    `👤 Usuário: *${escapeMd(user.push_name || num)}*`,
    `📱 Número: ${num}`,
    '',
    'Confirmar desbanimento?',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [
        { text: '✅ Confirmar Desbanimento', callback_data: A2_IDS.CONFIRM },
        { text: '❌ Cancelar', callback_data: A2_IDS.CANCEL },
      ],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

async function executeConfirmedBan(bot, chatId, admin) {
  const state = await getStateData(admin.telegram_id);
  if (state.action !== 'confirming_ban') {
    await bot.sendMessage(chatId, '⚠️ Nenhuma operação pendente.');
    return;
  }
  const { user_jid, user_num, user_name, reason } = state;
  const res = await banUser(user_jid, admin, reason);
  await clearState(admin.telegram_id);
  if (!res.ok) {
    let errMsg = '❌ Falha ao banir usuário.';
    if (res.error === 'already_banned') errMsg = '⚠️ Usuário já está banido.';
    else if (res.error === 'user_not_found') errMsg = '❌ Usuário não encontrado.';
    await bot.sendMessage(chatId, errMsg);
    return;
  }
  await admin01.logAdminAction(admin.telegram_id, 'ban_user', {
    user_jid, user_num, reason,
  });
  const text = [
    '🚫 *USUÁRIO BANIDO!*',
    '',
    `👤 Usuário: *${escapeMd(user_name)}*`,
    `📱 Número: ${user_num}`,
    '',
    'O acesso ao bot foi bloqueado.',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '👤 Voltar ao Perfil', callback_data: `${A2_IDS.USER_PREFIX}${user_num}` }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: kb });
}

async function executeConfirmedUnban(bot, chatId, admin) {
  const state = await getStateData(admin.telegram_id);
  if (state.action !== 'confirming_unban') {
    await bot.sendMessage(chatId, '⚠️ Nenhuma operação pendente.');
    return;
  }
  const { user_jid, user_num, user_name, reason } = state;
  const res = await unbanUser(user_jid, admin, reason);
  await clearState(admin.telegram_id);
  if (!res.ok) {
    let errMsg = '❌ Falha ao desbanir usuário.';
    if (res.error === 'not_banned') errMsg = '⚠️ Usuário não está banido.';
    else if (res.error === 'user_not_found') errMsg = '❌ Usuário não encontrado.';
    await bot.sendMessage(chatId, errMsg);
    return;
  }
  await admin01.logAdminAction(admin.telegram_id, 'unban_user', {
    user_jid, user_num, reason,
  });
  const text = [
    '🟢 *USUÁRIO DESBANIDO!*',
    '',
    `👤 Usuário: *${escapeMd(user_name)}*`,
    `📱 Número: ${user_num}`,
    '',
    'O acesso do usuário foi liberado novamente.',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '👤 Voltar ao Perfil', callback_data: `${A2_IDS.USER_PREFIX}${user_num}` }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ----------------------------------------------------------------------------
// HANDLERS PÚBLICOS
// ----------------------------------------------------------------------------

async function onCallback(bot, query, admin) {
  if (!query?.from?.id || !query?.message?.chat?.id) return false;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const telegramId = query.from.id;
  const data = query.data || '';

  try { await bot.answerCallbackQuery(query.id); } catch (e) { /* ignore */ }

  // Verificação de permissão
  if (!admin01.hasPermission(admin, PERM_ACCESS)) {
    await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este módulo.');
    return true;
  }

  // ── Entrada no módulo 2 (vindo do menu principal)
  if (data === A2_IDS.MENU) {
    await clearState(telegramId);
    await showMenu(bot, chatId, messageId);
    return true;
  }

  // ── Cancelar pendências
  if (data === A2_IDS.CANCEL) {
    await clearState(telegramId);
    const kb = {
      inline_keyboard: [
        [{ text: '👥 Menu de Usuários', callback_data: A2_IDS.MENU }],
        [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
      ],
    };
    await sendOrEdit(bot, chatId, messageId, '❌ Operação cancelada.', kb);
    return true;
  }

  // ── Confirmar
  if (data === A2_IDS.CONFIRM) {
    const state = await getStateData(telegramId);
    if (!state.action) {
      await bot.sendMessage(chatId, '⚠️ Nenhuma operação pendente.');
      return true;
    }
    if (state.action === 'confirming') {
      await executeConfirmedFinancialAction(bot, chatId, admin);
    } else if (state.action === 'confirming_ban') {
      await executeConfirmedBan(bot, chatId, admin);
    } else if (state.action === 'confirming_unban') {
      await executeConfirmedUnban(bot, chatId, admin);
    } else {
      await bot.sendMessage(chatId, '⚠️ Ação desconhecida.');
      await clearState(telegramId);
    }
    return true;
  }

  // ── Pesquisar
  if (data === A2_IDS.SEARCH) {
    await startSearch(bot, chatId, admin, messageId);
    return true;
  }

  // ── Estatísticas
  if (data === A2_IDS.STATS) {
    await showStats(bot, chatId, messageId);
    return true;
  }

  // ── Listagem paginada
  if (data.startsWith(A2_IDS.LIST_PREFIX)) {
    const page = parseInt(data.slice(A2_IDS.LIST_PREFIX.length), 10) || 0;
    await showList(bot, chatId, page, 'all', messageId);
    return true;
  }
  if (data.startsWith(A2_IDS.BANNED_PREFIX)) {
    const page = parseInt(data.slice(A2_IDS.BANNED_PREFIX.length), 10) || 0;
    await showList(bot, chatId, page, 'banned', messageId);
    return true;
  }
  if (data.startsWith(A2_IDS.ACTIVE_PREFIX)) {
    const page = parseInt(data.slice(A2_IDS.ACTIVE_PREFIX.length), 10) || 0;
    await showList(bot, chatId, page, 'active', messageId);
    return true;
  }

  // ── Perfil de usuário
  if (data.startsWith(A2_IDS.USER_PREFIX)) {
    const num = data.slice(A2_IDS.USER_PREFIX.length);
    await showUserProfile(bot, chatId, num, messageId);
    return true;
  }

  // ── Histórico
  if (data.startsWith(A2_IDS.HIST_PREFIX)) {
    const num = data.slice(A2_IDS.HIST_PREFIX.length);
    await showHistory(bot, chatId, num, messageId);
    return true;
  }

  // ── Ações financeiras
  const financialPrefixes = [
    [A2_IDS.ADD_SALDO_PREFIX, 'add_saldo'],
    [A2_IDS.REM_SALDO_PREFIX, 'rem_saldo'],
    [A2_IDS.ADD_BONUS_PREFIX, 'add_bonus'],
    [A2_IDS.REM_BONUS_PREFIX, 'rem_bonus'],
    [A2_IDS.ADD_COMM_PREFIX, 'add_comm'],
    [A2_IDS.REM_COMM_PREFIX, 'rem_comm'],
  ];
  for (const [prefix, actionType] of financialPrefixes) {
    if (data.startsWith(prefix)) {
      const num = data.slice(prefix.length);
      await startFinancialAction(bot, chatId, admin, actionType, num, messageId);
      return true;
    }
  }

  // ── Ban / Unban
  if (data.startsWith(A2_IDS.BAN_PREFIX)) {
    const num = data.slice(A2_IDS.BAN_PREFIX.length);
    await startBan(bot, chatId, admin, num, messageId);
    return true;
  }
  if (data.startsWith(A2_IDS.UNBAN_PREFIX)) {
    const num = data.slice(A2_IDS.UNBAN_PREFIX.length);
    await startUnban(bot, chatId, admin, num, messageId);
    return true;
  }

  return false;
}

async function onMessage(bot, msg, admin) {
  if (!msg?.chat?.id || !msg.from?.id) return false;
  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = (msg.text || '').trim();
  const lower = text.toLowerCase();

  if (!admin01.hasPermission(admin, PERM_ACCESS)) {
    return false;
  }

  const state = await getStateData(telegramId);
  if (!state || !state.action) return false;

  // ── Aguardando pesquisa
  if (state.action === 'awaiting_search') {
    if (lower === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Pesquisa cancelada.');
      return true;
    }
    await handleSearchText(bot, chatId, admin, text);
    return true;
  }

  // ── Aguardando valor
  if (state.action === 'awaiting_amount') {
    if (lower === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Operação cancelada.');
      return true;
    }
    await handleAmountText(bot, chatId, admin, text);
    return true;
  }

  // ── Confirmação: texto pode ser motivo opcional
  if (state.action === 'confirming' || state.action === 'confirming_ban' || state.action === 'confirming_unban') {
    if (lower === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Operação cancelada.');
      return true;
    }
    // Salva como motivo
    const updated = { ...state, reason: text.substring(0, 200) };
    await setState(telegramId, updated);
    await bot.sendMessage(
      chatId,
      `📝 Motivo registrado: *${escapeMd(updated.reason)}*\n\nUse o botão ✅ Confirmar para executar ou ❌ Cancelar para abortar.`,
      { parse_mode: 'Markdown' }
    );
    return true;
  }

  return false;
}

// ----------------------------------------------------------------------------
// CICLO DE VIDA
// ----------------------------------------------------------------------------

let _initialized = false;

async function init() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
  console.log('[ADMIN2] Módulo 2 do Painel Administrador inicializado.');
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  A2_IDS,
  PAGE_SIZE,
  init,
  onCallback,
  onMessage,
  // Utilidades reutilizáveis por módulos futuros
  getUser,
  searchUsers,
  listUsers,
  getStats,
  adjustBalance,
  adjustBonus,
  adjustCommission,
  banUser,
  unbanUser,
  fmtBRL,
  fmtDate,
  escapeMd,
  bareNumber,
  parseAmount,
};

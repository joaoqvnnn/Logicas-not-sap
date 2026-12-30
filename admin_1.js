'use strict';

// ============================================================================
// MÓDULO 1 — PAINEL ADMINISTRADOR — DASHBOARD E MENU PRINCIPAL (TELEGRAM)
// Dependências: pg (mesma DATABASE_URL do projeto)
// Variáveis de ambiente:
//   DATABASE_URL, DATABASE_SSL
//   ADMIN_TELEGRAM_ID   (opcional — cria admin principal no primeiro boot)
//   ADMIN_TELEGRAM_IDS  (opcional — múltiplos IDs separados por vírgula)
//   STORE_NAME          (fallback se não houver config no banco)
// Integração: admin_02.js .. admin_12.js via require() por convenção
//             (módulo X expõe onCallback(bot, query, admin) e/ou
//              onMessage(bot, msg, admin))
// ============================================================================

const { Pool } = require('pg');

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

    CREATE TABLE IF NOT EXISTS admin_users (
      telegram_id BIGINT PRIMARY KEY,
      name TEXT,
      username TEXT,
      level TEXT NOT NULL DEFAULT 'geral',
      permissions JSONB DEFAULT '[]'::jsonb,
      active BOOLEAN DEFAULT TRUE,
      state_module INTEGER,
      state_data JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_admin_users_active ON admin_users(active);
    CREATE INDEX IF NOT EXISTS idx_admin_users_level ON admin_users(level);

    CREATE TABLE IF NOT EXISTS admin_logs (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      action TEXT NOT NULL,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_admin_logs_telegram ON admin_logs(telegram_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_admin_logs_action ON admin_logs(action);

    CREATE TABLE IF NOT EXISTS admin_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES / PERMISSÕES
// ----------------------------------------------------------------------------

const A1_IDS = {
  CB_HOME: 'adm_1',
  CB_REFRESH: 'adm_refresh',
  CB_BACK: 'adm_back',
};

const LEVELS = {
  PRINCIPAL: 'principal',
  GERAL: 'geral',
  ESPECIFICO: 'especifico',
};

const ALL_PERMISSIONS = [
  'users', 'messages', 'buttons', 'products', 'stock',
  'payments', 'affiliates', 'campaigns', 'notifications',
  'system', 'personalization',
];

const PERMISSION_BY_MODULE = {
  2: 'users',
  3: 'messages',
  4: 'buttons',
  5: 'products',
  6: 'stock',
  7: 'payments',
  8: 'affiliates',
  9: 'campaigns',
  10: 'notifications',
  11: 'system',
  12: 'personalization',
};

const MODULE_BUTTONS = [
  [{ text: '👥 Usuários', callback_data: 'adm_2' }, { text: '💬 Mensagens', callback_data: 'adm_3' }],
  [{ text: '🔘 Botões/Flows', callback_data: 'adm_4' }, { text: '🛍️ Produtos', callback_data: 'adm_5' }],
  [{ text: '📦 Estoque', callback_data: 'adm_6' }, { text: '💰 Pagamentos', callback_data: 'adm_7' }],
  [{ text: '🤝 Afiliados', callback_data: 'adm_8' }, { text: '📢 Envios', callback_data: 'adm_9' }],
  [{ text: '🔔 Notificações', callback_data: 'adm_10' }, { text: '⚙️ Sistema', callback_data: 'adm_11' }],
  [{ text: '🎨 Personalização', callback_data: 'adm_12' }, { text: '🔄 Atualizar', callback_data: 'adm_refresh' }],
];

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

function fmtBRL(v) {
  return `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;
}

function escapeMd(s) {
  if (s === null || s === undefined) return '-';
  return String(s).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

// ----------------------------------------------------------------------------
// HELPERS DE ADMIN
// ----------------------------------------------------------------------------

async function getAdmin(telegramId) {
  const db = getPool();
  const res = await db.query('SELECT * FROM admin_users WHERE telegram_id = $1', [telegramId]);
  return res.rows[0] || null;
}

async function verifyAdmin(telegramId) {
  const admin = await getAdmin(telegramId);
  if (!admin || !admin.active) return null;
  return admin;
}

async function createAdmin({
  telegramId,
  name,
  username = null,
  level = LEVELS.GERAL,
  permissions = null,
  active = true,
}) {
  const db = getPool();
  const perms =
    permissions ||
    (level === LEVELS.PRINCIPAL || level === LEVELS.GERAL ? ALL_PERMISSIONS : []);
  const res = await db.query(
    `INSERT INTO admin_users (telegram_id, name, username, level, permissions, active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, NOW(), NOW())
     ON CONFLICT (telegram_id) DO UPDATE
     SET name = COALESCE(EXCLUDED.name, admin_users.name),
         username = COALESCE(EXCLUDED.username, admin_users.username),
         level = EXCLUDED.level,
         permissions = EXCLUDED.permissions,
         active = EXCLUDED.active,
         updated_at = NOW()
     RETURNING *`,
    [telegramId, name || 'Admin', username, level, JSON.stringify(perms), active]
  );
  return res.rows[0];
}

async function updateAdmin(telegramId, patch) {
  const db = getPool();
  const allowed = ['name', 'username', 'level', 'permissions', 'active'];
  const sets = [];
  const params = [];
  let i = 1;
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = $${i}${k === 'permissions' ? '::jsonb' : ''}`);
      params.push(k === 'permissions' ? JSON.stringify(patch[k]) : patch[k]);
      i += 1;
    }
  }
  if (sets.length === 0) return null;
  params.push(telegramId);
  const sql = `UPDATE admin_users SET ${sets.join(', ')}, updated_at = NOW() WHERE telegram_id = $${i} RETURNING *`;
  const res = await db.query(sql, params);
  return res.rows[0] || null;
}

async function deleteAdmin(telegramId) {
  const db = getPool();
  const res = await db.query(
    'DELETE FROM admin_users WHERE telegram_id = $1 RETURNING telegram_id',
    [telegramId]
  );
  return res.rowCount > 0;
}

function hasPermission(admin, permission) {
  if (!admin) return false;
  if (admin.level === LEVELS.PRINCIPAL || admin.level === LEVELS.GERAL) return true;
  if (admin.level === LEVELS.ESPECIFICO) {
    const perms = Array.isArray(admin.permissions) ? admin.permissions : [];
    return perms.includes(permission);
  }
  return false;
}

async function logAdminAction(telegramId, action, details = null) {
  try {
    const db = getPool();
    await db.query(
      'INSERT INTO admin_logs (telegram_id, action, details) VALUES ($1, $2, $3::jsonb)',
      [telegramId, action, details ? JSON.stringify(details) : '{}']
    );
  } catch (err) {
    console.error('[ADMIN1] Erro ao registrar log:', err.message);
  }
}

async function setAdminState(telegramId, moduleNum, data = {}) {
  const db = getPool();
  await db.query(
    'UPDATE admin_users SET state_module = $1, state_data = $2::jsonb, updated_at = NOW() WHERE telegram_id = $3',
    [moduleNum, JSON.stringify(data), telegramId]
  );
}

async function clearAdminState(telegramId) {
  const db = getPool();
  await db.query(
    'UPDATE admin_users SET state_module = NULL, state_data = $1::jsonb, updated_at = NOW() WHERE telegram_id = $2',
    ['{}', telegramId]
  );
}

async function getAdminState(telegramId) {
  const admin = await getAdmin(telegramId);
  if (!admin || !admin.state_module) return null;
  return { module: admin.state_module, data: admin.state_data || {} };
}

// ----------------------------------------------------------------------------
// SEED DO ADMIN PRINCIPAL (via env)
// ----------------------------------------------------------------------------

async function seedFromEnv() {
  const db = getPool();
  const c = await db.query('SELECT COUNT(*)::int AS c FROM admin_users');
  if (c.rows[0].c > 0) return;

  const ids = [];
  if (process.env.ADMIN_TELEGRAM_ID) ids.push(process.env.ADMIN_TELEGRAM_ID.trim());
  if (process.env.ADMIN_TELEGRAM_IDS) {
    process.env.ADMIN_TELEGRAM_IDS.split(',').forEach((s) => {
      const t = s.trim();
      if (t) ids.push(t);
    });
  }
  if (ids.length === 0) {
    console.warn(
      '[ADMIN1] Nenhum admin principal configurado. Defina ADMIN_TELEGRAM_ID no .env para criar automaticamente.'
    );
    return;
  }

  for (const idStr of ids) {
    const id = parseInt(idStr, 10);
    if (!Number.isFinite(id)) {
      console.warn(`[ADMIN1] ID inválido em ADMIN_TELEGRAM_ID(S): "${idStr}"`);
      continue;
    }
    try {
      await createAdmin({
        telegramId: id,
        name: 'Administrador Principal',
        level: LEVELS.PRINCIPAL,
      });
      console.log(`[ADMIN1] ✅ Admin principal criado: ${id}`);
    } catch (err) {
      console.error(`[ADMIN1] Falha ao criar admin ${id}:`, err.message);
    }
  }
}

// ----------------------------------------------------------------------------
// ESTATÍSTICAS DO DASHBOARD
// ----------------------------------------------------------------------------

async function getStoreName() {
  try {
    const r = await getPool().query(
      `SELECT value FROM module_configs WHERE key = 'm1_root' LIMIT 1`
    );
    if (r.rows[0]?.value?.storeName) return r.rows[0].value.storeName;
  } catch (e) { /* ignore */ }

  try {
    const r = await getPool().query(
      `SELECT value FROM admin_configs WHERE key = 'root' LIMIT 1`
    );
    if (r.rows[0]?.value?.storeName) return r.rows[0].value.storeName;
  } catch (e) { /* ignore */ }

  return process.env.STORE_NAME || 'Minha Loja';
}

async function getStats() {
  const db = getPool();
  const tz = `AT TIME ZONE 'America/Sao_Paulo'`;
  const soldStatuses = `'processing','completed','delivered'`;

  const queries = [
    db.query(`SELECT COUNT(*)::int AS c FROM users`).catch(() => ({ rows: [{ c: 0 }] })),
    db
      .query(`SELECT COUNT(*)::int AS c FROM users WHERE access_granted = TRUE`)
      .catch(() => ({ rows: [{ c: 0 }] })),
    db
      .query(`SELECT COUNT(*)::int AS c FROM users WHERE banned = TRUE`)
      .catch(() => ({ rows: [{ c: 0 }] })),
    db
      .query(
        `SELECT COUNT(*)::int AS c FROM users WHERE (created_at ${tz})::date = (NOW() ${tz})::date`
      )
      .catch(() => ({ rows: [{ c: 0 }] })),
    db
      .query(`
        SELECT COUNT(*)::int AS c, COALESCE(SUM(amount),0)::numeric AS total
        FROM m2_payments
        WHERE status = 'paid' AND (paid_at ${tz})::date = (NOW() ${tz})::date
      `)
      .catch(() => ({ rows: [{ c: 0, total: 0 }] })),
    db
      .query(`
        SELECT COUNT(*)::int AS c, COALESCE(SUM(price_paid),0)::numeric AS total
        FROM m3_purchases
        WHERE status IN (${soldStatuses}) AND (created_at ${tz})::date = (NOW() ${tz})::date
      `)
      .catch(() => ({ rows: [{ c: 0, total: 0 }] })),
    db
      .query(`
        SELECT COALESCE(SUM(price_paid),0)::numeric AS total
        FROM m3_purchases
        WHERE status IN (${soldStatuses})
          AND (created_at ${tz}) >= date_trunc('month', NOW() ${tz})
      `)
      .catch(() => ({ rows: [{ total: 0 }] })),
    db
      .query(`
        SELECT COALESCE(SUM(price_paid),0)::numeric AS total, COUNT(*)::int AS c
        FROM m3_purchases
        WHERE status IN (${soldStatuses})
      `)
      .catch(() => ({ rows: [{ total: 0, c: 0 }] })),
    db
      .query(
        `SELECT COUNT(*)::int AS c FROM m2_payments WHERE status = 'pending' AND expires_at > NOW()`
      )
      .catch(() => ({ rows: [{ c: 0 }] })),
    db
      .query(
        `SELECT COUNT(*)::int AS c, COALESCE(SUM(stock),0)::int AS stock FROM m3_products WHERE active = TRUE`
      )
      .catch(() => ({ rows: [{ c: 0, stock: 0 }] })),
    db
      .query(
        `SELECT COUNT(*)::int AS c FROM m3_products WHERE active = TRUE AND stock <= 0`
      )
      .catch(() => ({ rows: [{ c: 0 }] })),
  ];

  const results = await Promise.all(queries);

  return {
    totalUsers: results[0].rows[0].c,
    activeUsers: results[1].rows[0].c,
    bannedUsers: results[2].rows[0].c,
    newUsersToday: results[3].rows[0].c,
    pixTodayCount: results[4].rows[0].c,
    pixTodayTotal: Number(results[4].rows[0].total),
    salesTodayCount: results[5].rows[0].c,
    salesTodayTotal: Number(results[5].rows[0].total),
    revenueMonth: Number(results[6].rows[0].total),
    revenueTotal: Number(results[7].rows[0].total),
    totalSales: results[7].rows[0].c,
    pendingPayments: results[8].rows[0].c,
    totalProducts: results[9].rows[0].c,
    totalStock: results[9].rows[0].stock,
    outOfStock: results[10].rows[0].c,
  };
}

// ----------------------------------------------------------------------------
// MENSAGENS
// ----------------------------------------------------------------------------

async function buildDashboardText(admin) {
  const storeName = await getStoreName();
  const s = await getStats();
  const levelLabel =
    admin.level === LEVELS.PRINCIPAL
      ? 'Administrador Principal'
      : admin.level === LEVELS.GERAL
        ? 'Administrador Geral'
        : 'Administrador Específico';

  return [
    '⚙️ *PAINEL ADMINISTRADOR*',
    '',
    `Bem-vindo ao painel de controle da *${escapeMd(storeName)}*!`,
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    '📊 *INDICADORES*',
    '',
    '👥 *Usuários*',
    `• Total: *${s.totalUsers}*`,
    `• Ativos: *${s.activeUsers}*`,
    `• Banidos: *${s.bannedUsers}*`,
    `• Novos hoje: *${s.newUsersToday}*`,
    '',
    '💰 *Financeiro — Hoje*',
    `• PIX recebidos: *${s.pixTodayCount}* (${fmtBRL(s.pixTodayTotal)})`,
    `• Vendas: *${s.salesTodayCount}* (${fmtBRL(s.salesTodayTotal)})`,
    '',
    '📈 *Receita*',
    `• Mês atual: *${fmtBRL(s.revenueMonth)}*`,
    `• Total acumulada: *${fmtBRL(s.revenueTotal)}*`,
    `• Total de vendas: *${s.totalSales}*`,
    '',
    '💳 *Pagamentos*',
    `• Pendentes: *${s.pendingPayments}*`,
    '',
    '🛍️ *Produtos e Estoque*',
    `• Produtos cadastrados: *${s.totalProducts}*`,
    `• Estoque total: *${s.totalStock}*`,
    `• Esgotados: *${s.outOfStock}*`,
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    '👤 *Administrador*',
    `• Nome: ${escapeMd(admin.name || 'Admin')}`,
    `• Nível: ${levelLabel}`,
    '',
    'Escolha uma opção abaixo:',
  ].join('\n');
}

function buildMainMenuKeyboard() {
  return { inline_keyboard: MODULE_BUTTONS };
}

async function sendOrEdit(bot, chatId, messageId, text, keyboard) {
  const options = {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
    disable_web_page_preview: true,
  };
  if (messageId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...options });
      return;
    } catch (err) {
      const msg = String(err.message || '');
      if (msg.includes('message is not modified')) return;
    }
  }
  await bot.sendMessage(chatId, text, options);
}

async function sendDashboard(bot, chatId, admin, opts = {}) {
  const text = await buildDashboardText(admin);
  const keyboard = buildMainMenuKeyboard();
  await sendOrEdit(bot, chatId, opts.editMessageId || null, text, keyboard);
}

// ----------------------------------------------------------------------------
// ROTEAMENTO PARA MÓDULOS admin_02 .. admin_12
// ----------------------------------------------------------------------------

function moduleExists(moduleNum) {
  const fileNum = String(moduleNum).padStart(2, '0');
  try {
    require(`./admin_${fileNum}`);
    return { exists: true };
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return { exists: false };
    console.error(`[ADMIN1] Módulo admin_${fileNum} existe mas falhou ao carregar:`, err.message);
    return { exists: true, error: err.message };
  }
}

async function routeToModule(moduleNum, bot, payload, admin) {
  const fileNum = String(moduleNum).padStart(2, '0');
  let mod;
  try {
    mod = require(`./admin_${fileNum}`);
  } catch (err) {
    return { installed: false };
  }

  try {
    if (payload.isCallback) {
      if (typeof mod.onCallback === 'function') {
        const handled = await mod.onCallback(bot, payload.query, admin);
        return { installed: true, handled: !!handled };
      }
    } else {
      if (typeof mod.onMessage === 'function') {
        const handled = await mod.onMessage(bot, payload.message, admin);
        return { installed: true, handled: !!handled };
      }
    }
    return { installed: true, handled: false, reason: 'no_handler' };
  } catch (err) {
    console.error(`[ADMIN1] Erro no handler do módulo ${fileNum}:`, err.message);
    return { installed: true, handled: false, error: err.message };
  }
}

// ----------------------------------------------------------------------------
// HANDLERS PÚBLICOS
// ----------------------------------------------------------------------------

async function onMessage(bot, msg) {
  if (!msg?.chat?.id || !msg.from?.id) return false;
  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = (msg.text || '').trim();
  const lower = text.toLowerCase();

  const admin = await verifyAdmin(telegramId);
  if (!admin) {
    try {
      await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este painel.');
    } catch (e) { /* ignore */ }
    return true;
  }

  // Atualizar metadados do admin
  try {
    const patch = {};
    const fromName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').trim();
    if (fromName && fromName !== admin.name) patch.name = fromName;
    if (msg.from.username && msg.from.username !== admin.username) {
      patch.username = msg.from.username;
    }
    if (Object.keys(patch).length > 0) {
      await updateAdmin(telegramId, patch);
    }
  } catch (e) { /* ignore */ }

  // Comandos globais
  if (lower === '/start' || lower === '/admin' || lower === '/painel' || lower === '/menu') {
    await clearAdminState(telegramId);
    await sendDashboard(bot, chatId, admin);
    await logAdminAction(telegramId, 'dashboard_open');
    return true;
  }

  if (lower === '/ajuda' || lower === '/help') {
    await bot.sendMessage(
      chatId,
      '💡 *Comandos disponíveis*\n\n' +
        '/start — Abrir o painel\n' +
        '/ajuda — Esta mensagem\n\n' +
        'Use os botões do painel para navegar entre os módulos.',
      { parse_mode: 'Markdown' }
    );
    return true;
  }

  // Delegação para o módulo ativo
  const state = await getAdminState(telegramId);
  if (state && state.module && state.module !== 1) {
    const res = await routeToModule(
      state.module,
      bot,
      { isCallback: false, message: msg },
      admin
    );
    if (res.installed && res.handled) return true;
  }

  // Fallback: reabrir dashboard
  await sendDashboard(bot, chatId, admin);
  return true;
}

async function onCallback(bot, query) {
  if (!query?.from?.id || !query?.message?.chat?.id) return false;
  const telegramId = query.from.id;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const data = query.data || '';

  try { await bot.answerCallbackQuery(query.id); } catch (e) { /* ignore */ }

  const admin = await verifyAdmin(telegramId);
  if (!admin) {
    try {
      await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este painel.');
    } catch (e) { /* ignore */ }
    return true;
  }

  // Atualizar metadados do admin
  try {
    const patch = {};
    const fromName = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ').trim();
    if (fromName && fromName !== admin.name) patch.name = fromName;
    if (query.from.username && query.from.username !== admin.username) {
      patch.username = query.from.username;
    }
    if (Object.keys(patch).length > 0) {
      await updateAdmin(telegramId, patch);
    }
  } catch (e) { /* ignore */ }

  // Navegação raiz (voltar/atualizar)
  if (data === A1_IDS.CB_HOME || data === A1_IDS.CB_REFRESH || data === A1_IDS.CB_BACK) {
    await clearAdminState(telegramId);
    await sendDashboard(bot, chatId, admin, { editMessageId: messageId });
    if (data === A1_IDS.CB_REFRESH) {
      await logAdminAction(telegramId, 'dashboard_refresh');
    }
    return true;
  }

  // Navegação para módulos 2..12 e callbacks internos
  const match = data.match(/^adm_(\d+)(_.*)?$/);
  if (match) {
    const moduleNum = parseInt(match[1], 10);
    if (moduleNum >= 2 && moduleNum <= 12) {
      const perm = PERMISSION_BY_MODULE[moduleNum];
      if (perm && !hasPermission(admin, perm)) {
        await bot.sendMessage(chatId, '🚫 Você não tem permissão para acessar este módulo.');
        return true;
      }

      const check = moduleExists(moduleNum);
      if (!check.exists) {
        await bot.sendMessage(chatId, `⚠️ Módulo ${moduleNum} ainda não está instalado.`);
        return true;
      }

      await logAdminAction(telegramId, 'module_access', { module: moduleNum });
      await setAdminState(telegramId, moduleNum, {});

      const res = await routeToModule(moduleNum, bot, { isCallback: true, query }, admin);
      if (res.error) {
        await bot.sendMessage(chatId, `❌ Erro no módulo ${moduleNum}. Tente novamente.`);
      }
      return true;
    }
  }

  // Delegação para o módulo ativo (callbacks internos)
  const state = await getAdminState(telegramId);
  if (state && state.module && state.module !== 1) {
    const res = await routeToModule(state.module, bot, { isCallback: true, query }, admin);
    if (res.installed && res.handled) return true;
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
  await seedFromEnv();
  _initialized = true;
  console.log('[ADMIN1] Módulo 1 do Painel Administrador inicializado.');
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  A1_IDS,
  LEVELS,
  ALL_PERMISSIONS,
  PERMISSION_BY_MODULE,
  MODULE_BUTTONS,

  // ciclo de vida
  init,
  onMessage,
  onCallback,

  // admin CRUD
  getAdmin,
  verifyAdmin,
  createAdmin,
  updateAdmin,
  deleteAdmin,
  hasPermission,
  logAdminAction,

  // state
  setAdminState,
  clearAdminState,
  getAdminState,

  // dashboard
  getStats,
  getStoreName,
  sendDashboard,
  buildDashboardText,
  buildMainMenuKeyboard,

  // roteamento
  routeToModule,
};

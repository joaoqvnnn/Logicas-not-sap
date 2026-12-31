'use strict';

// ============================================================================
// MÓDULO 5 — PAINEL ADMINISTRADOR — GERENCIAMENTO COMPLETO DE PRODUTOS
// Dependências: pg, admin_01.js
// Integração: m3_products (compartilhado com M3 do Member),
//             admin_01 (permissões, estado, logs)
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

  // Extende m3_products com colunas administrativas (não destrutivo)
  await db.query(`
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS product_type TEXT DEFAULT 'subscription';
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS delivery_config JSONB DEFAULT '{}'::jsonb;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS original_price NUMERIC(12,2);
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS promo_price NUMERIC(12,2);
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS promo_start TIMESTAMPTZ;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS promo_end TIMESTAMPTZ;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS promo_active BOOLEAN DEFAULT FALSE;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS created_by BIGINT;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS updated_by BIGINT;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS deleted BOOLEAN DEFAULT FALSE;
    ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_m3_products_category ON m3_products(category);
    CREATE INDEX IF NOT EXISTS idx_m3_products_deleted ON m3_products(deleted) WHERE deleted = FALSE;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS a5_categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      image_url TEXT,
      sort_order INTEGER DEFAULT 0,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a5_cat_active ON a5_categories(active, sort_order);

    CREATE TABLE IF NOT EXISTS admin_5_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      admin_name TEXT,
      item_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      old_value JSONB,
      new_value JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a5_hist_item ON admin_5_history(item_type, item_id);
    CREATE INDEX IF NOT EXISTS idx_a5_hist_created ON admin_5_history(created_at DESC);
  `);
}

// ═══════════════════════════════════════════════════════════════════════════
// IDENTIFICADORES
// ═══════════════════════════════════════════════════════════════════════════

const A5_IDS = {
  MENU: 'adm_5',
  NEW: 'a5_new',
  LIST: 'a5_list_',
  CAT_LIST: 'a5_cats',
  CAT_NEW: 'a5_catnew',
  CAT_EDIT: 'a5_catedit_',
  CAT_DEL: 'a5_catdel_',
  PROMO_LIST: 'a5_promos',
  PROMO_ACTIVATE: 'a5_prom_act_',
  PROMO_DEACT: 'a5_prom_deact_',
  DELETE_LIST: 'a5_dellist_',
  DELETE_PREFIX: 'a5_del_',
  PRODUCT_PREFIX: 'a5_p_',
  EDIT_FIELD_PREFIX: 'a5_ef_',
  TOGGLE_PREFIX: 'a5_tg_',
  CONFIRM: 'a5_ok',
  CANCEL: 'a5_no',
  SKIP: 'a5_skip',
  STOCK_VIEW: 'a5_stock_',
  HISTORY_VIEW: 'a5_hist_',
  BACK_MENU: 'a5_menu',
  PAGE_PREFIX: 'a5_page_',
  FILTER_PREFIX: 'a5_flt_',
  SEARCH_TRIG: 'a5_search',
  DEL_CONFIRM: 'a5_delok_',
};

const PERM = 'products';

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

function truncate(s, n = 60) {
  if (!s) return '';
  const t = String(s);
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function parsePrice(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\s/g, '').replace(/[Rr]\$/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function parsePositiveInt(text) {
  if (!/^\d+$/.test(String(text).trim())) return null;
  const n = parseInt(text, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseDateBR(text) {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!m) return null;
  const d = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10) - 1;
  const y = parseInt(m[3], 10);
  const h = m[4] ? parseInt(m[4], 10) : 23;
  const mi = m[5] ? parseInt(m[5], 10) : 59;
  const dt = new Date(Date.UTC(y, mo, d, h, mi));
  if (isNaN(dt.getTime())) return null;
  return dt;
}

function genId(prefix = 'prod') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// AUDITORIA
// ═══════════════════════════════════════════════════════════════════════════

async function logHistory(admin, itemType, itemId, operation, oldValue = null, newValue = null) {
  try {
    await getPool().query(
      `INSERT INTO admin_5_history (telegram_id, admin_name, item_type, item_id, operation, old_value, new_value)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
      [
        admin.telegram_id,
        admin.name || 'Admin',
        itemType,
        String(itemId),
        operation,
        oldValue ? JSON.stringify(oldValue) : null,
        newValue ? JSON.stringify(newValue) : null,
      ]
    );
  } catch (err) {
    console.error('[ADMIN5] logHistory:', err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// PRODUTOS — CRUD
// ═══════════════════════════════════════════════════════════════════════════

async function getProduct(id) {
  const r = await getPool().query('SELECT * FROM m3_products WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function listProducts({ page = 0, filter = 'all', search = null } = {}) {
  const db = getPool();
  const where = ['deleted = FALSE'];
  const params = [];
  let i = 1;

  if (filter === 'active') where.push('active = TRUE AND visible = TRUE');
  else if (filter === 'inactive') where.push('(active = FALSE OR visible = FALSE)');
  else if (filter === 'nostock') where.push('stock <= 0');

  if (search) {
    where.push(`(name ILIKE $${i} OR id ILIKE $${i} OR description ILIKE $${i})`);
    params.push(`%${search}%`);
    i += 1;
  }

  const wSql = where.join(' AND ');
  const totalRes = await db.query(`SELECT COUNT(*)::int AS c FROM m3_products WHERE ${wSql}`, params);
  const total = totalRes.rows[0].c;

  params.push(PAGE_SIZE);
  const offset = page * PAGE_SIZE;
  params.push(offset);
  const rowsRes = await db.query(
    `SELECT * FROM m3_products WHERE ${wSql}
     ORDER BY sort_order ASC, created_at DESC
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

async function createProduct(data, admin) {
  const db = getPool();
  const id = data.id || genId();
  const res = await db.query(
    `INSERT INTO m3_products
      (id, name, description, price, stock, category, image_url, activation_url,
       visible, active, sort_order, emoji, validity_date, product_type, delivery_config,
       created_by, updated_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$16,NOW(),NOW())
     RETURNING *`,
    [
      id,
      data.name,
      data.description || null,
      data.price,
      data.stock || 0,
      data.category || null,
      data.image_url || null,
      data.activation_url || null,
      data.visible !== false,
      data.active !== false,
      data.sort_order || 0,
      data.emoji || '📦',
      data.validity_date || null,
      data.product_type || 'subscription',
      JSON.stringify(data.delivery_config || {}),
      admin.telegram_id,
    ]
  );
  await logHistory(admin, 'product', id, 'create', null, res.rows[0]);
  return res.rows[0];
}

async function updateProduct(id, patch, admin) {
  const db = getPool();
  const before = await getProduct(id);
  if (!before) return { ok: false, error: 'not_found' };

  const allowed = [
    'name', 'description', 'price', 'stock', 'category', 'image_url',
    'activation_url', 'visible', 'active', 'sort_order', 'emoji',
    'validity_date', 'product_type', 'delivery_config',
  ];
  const sets = [];
  const params = [];
  let i = 1;
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = $${i}${k === 'delivery_config' ? '::jsonb' : ''}`);
      params.push(k === 'delivery_config' ? JSON.stringify(patch[k]) : patch[k]);
      i += 1;
    }
  }
  if (sets.length === 0) return { ok: true, unchanged: true, product: before };

  sets.push(`updated_by = $${i}`);
  params.push(admin.telegram_id);
  i += 1;
  sets.push('updated_at = NOW()');
  params.push(id);

  const sql = `UPDATE m3_products SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`;
  const res = await db.query(sql, params);
  await logHistory(admin, 'product', id, 'update', before, res.rows[0]);
  return { ok: true, product: res.rows[0] };
}

async function getProductSalesCount(id) {
  try {
    const r = await getPool().query(
      `SELECT COUNT(*)::int AS c, COALESCE(SUM(price_paid),0)::numeric AS total
       FROM m3_purchases WHERE product_id = $1`,
      [id]
    );
    return { count: r.rows[0].c, total: Number(r.rows[0].total) };
  } catch {
    return { count: 0, total: 0 };
  }
}

async function deleteProduct(id, admin) {
  const db = getPool();
  const before = await getProduct(id);
  if (!before) return { ok: false, error: 'not_found' };

  const sales = await getProductSalesCount(id);

  // Se há vendas → soft delete (não apaga histórico)
  // Se não há vendas → delete físico
  if (sales.count > 0) {
    await db.query(
      `UPDATE m3_products SET deleted = TRUE, deleted_at = NOW(), active = FALSE, visible = FALSE, updated_by = $2, updated_at = NOW() WHERE id = $1`,
      [id, admin.telegram_id]
    );
    await logHistory(admin, 'product', id, 'soft_delete', before, { deleted: true });
    return { ok: true, mode: 'soft', salesCount: sales.count };
  }

  await db.query('DELETE FROM m3_products WHERE id = $1', [id]);
  await logHistory(admin, 'product', id, 'hard_delete', before, null);
  return { ok: true, mode: 'hard' };
}

// ═══════════════════════════════════════════════════════════════════════════
// PROMOÇÕES
// ═══════════════════════════════════════════════════════════════════════════

async function activatePromo(id, promoPrice, startAt, endAt, admin) {
  const db = getPool();
  const before = await getProduct(id);
  if (!before) return { ok: false, error: 'not_found' };
  if (promoPrice >= Number(before.price) && !before.promo_active) {
    return { ok: false, error: 'promo_not_lower' };
  }

  const originalPrice = before.promo_active ? before.original_price : before.price;
  const res = await db.query(
    `UPDATE m3_products
     SET original_price = $2,
         promo_price = $3,
         promo_start = $4,
         promo_end = $5,
         promo_active = TRUE,
         price = $3,
         updated_by = $6,
         updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, originalPrice, promoPrice, startAt, endAt, admin.telegram_id]
  );
  await logHistory(admin, 'product', id, 'promo_activate', before, res.rows[0]);
  return { ok: true, product: res.rows[0] };
}

async function deactivatePromo(id, admin) {
  const db = getPool();
  const before = await getProduct(id);
  if (!before) return { ok: false, error: 'not_found' };
  if (!before.promo_active) return { ok: false, error: 'no_active_promo' };

  const restorePrice = before.original_price || before.price;
  const res = await db.query(
    `UPDATE m3_products
     SET price = $2,
         promo_active = FALSE,
         promo_price = NULL,
         promo_start = NULL,
         promo_end = NULL,
         original_price = NULL,
         updated_by = $3,
         updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, restorePrice, admin.telegram_id]
  );
  await logHistory(admin, 'product', id, 'promo_deactivate', before, res.rows[0]);
  return { ok: true, product: res.rows[0] };
}

/**
 * Processa promoções expiradas. Chamado periodicamente (ver startPromoWatcher).
 */
async function processExpiredPromos() {
  const db = getPool();
  const res = await db.query(`
    SELECT id, original_price FROM m3_products
    WHERE promo_active = TRUE
      AND ((promo_start IS NOT NULL AND promo_start > NOW())
           OR (promo_end IS NOT NULL AND promo_end < NOW()))
  `);
  for (const row of res.rows) {
    try {
      await db.query(
        `UPDATE m3_products
         SET price = COALESCE(original_price, price),
             promo_active = FALSE,
             promo_price = NULL,
             promo_start = NULL,
             promo_end = NULL,
             original_price = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [row.id]
      );
      console.log(`[ADMIN5] Promoção expirada revertida: ${row.id}`);
    } catch (err) {
      console.error('[ADMIN5] Erro ao reverter promo:', err.message);
    }
  }
  return res.rowCount;
}

let _promoWatcher = null;
function startPromoWatcher() {
  if (_promoWatcher) return;
  _promoWatcher = setInterval(() => {
    processExpiredPromos().catch((err) =>
      console.error('[ADMIN5] Promo watcher:', err.message)
    );
  }, 60 * 1000); // a cada minuto
}

// ═══════════════════════════════════════════════════════════════════════════
// CATEGORIAS
// ═══════════════════════════════════════════════════════════════════════════

async function listCategories() {
  const r = await getPool().query(
    'SELECT * FROM a5_categories ORDER BY sort_order ASC, name ASC'
  );
  return r.rows;
}

async function getCategory(id) {
  const r = await getPool().query('SELECT * FROM a5_categories WHERE id = $1', [id]);
  return r.rows[0] || null;
}

async function createCategory({ name, description = null, image_url = null, sort_order = 0 }, admin) {
  const id = `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  try {
    const r = await getPool().query(
      `INSERT INTO a5_categories (id, name, description, image_url, sort_order, active)
       VALUES ($1,$2,$3,$4,$5,TRUE) RETURNING *`,
      [id, name, description, image_url, sort_order]
    );
    await logHistory(admin, 'category', id, 'create', null, r.rows[0]);
    return { ok: true, category: r.rows[0] };
  } catch (err) {
    if (String(err.message).includes('duplicate key')) {
      return { ok: false, error: 'duplicate_name' };
    }
    return { ok: false, error: err.message };
  }
}

async function updateCategory(id, patch, admin) {
  const before = await getCategory(id);
  if (!before) return { ok: false, error: 'not_found' };

  const allowed = ['name', 'description', 'image_url', 'sort_order', 'active'];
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
  if (sets.length === 0) return { ok: true, category: before };
  sets.push('updated_at = NOW()');
  params.push(id);

  try {
    const r = await getPool().query(
      `UPDATE a5_categories SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
      params
    );
    await logHistory(admin, 'category', id, 'update', before, r.rows[0]);
    return { ok: true, category: r.rows[0] };
  } catch (err) {
    if (String(err.message).includes('duplicate key')) {
      return { ok: false, error: 'duplicate_name' };
    }
    return { ok: false, error: err.message };
  }
}

async function deleteCategory(id, admin) {
  const before = await getCategory(id);
  if (!before) return { ok: false, error: 'not_found' };

  const productsCount = await getPool().query(
    'SELECT COUNT(*)::int AS c FROM m3_products WHERE category = $1 AND deleted = FALSE',
    [before.name]
  );
  const count = productsCount.rows[0].c;

  // Desvincula produtos da categoria antes de excluir
  await getPool().query(
    `UPDATE m3_products SET category = NULL, updated_at = NOW() WHERE category = $1 AND deleted = FALSE`,
    [before.name]
  );
  await getPool().query('DELETE FROM a5_categories WHERE id = $1', [id]);
  await logHistory(admin, 'category', id, 'delete', before, { productsUnlinked: count });
  return { ok: true, unlinkedProducts: count };
}

// ═══════════════════════════════════════════════════════════════════════════
// ESTADO (via admin_01)
// ═══════════════════════════════════════════════════════════════════════════

async function setState(telegramId, data) {
  await admin01.setAdminState(telegramId, 5, data);
}
async function clearState(telegramId) {
  await admin01.clearAdminState(telegramId);
}
async function getStateData(telegramId) {
  const st = await admin01.getAdminState(telegramId);
  if (!st || st.module !== 5) return null;
  return st.data || {};
}

// ═══════════════════════════════════════════════════════════════════════════
// TELAS — MENU PRINCIPAL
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
  const text = [
    '🛍️ *GERENCIAMENTO DE PRODUTOS*',
    '',
    'Administre o catálogo da loja: cadastro, preços, promoções e categorias.',
  ].join('\n');
  const kb = {
    inline_keyboard: [
      [{ text: '➕ Cadastrar Novo Produto', callback_data: A5_IDS.NEW }],
      [{ text: '📋 Listar Produtos', callback_data: `${A5_IDS.LIST}0_all` }],
      [{ text: '🏷️ Gerenciar Categorias', callback_data: A5_IDS.CAT_LIST }],
      [{ text: '💰 Promoções', callback_data: A5_IDS.PROMO_LIST }],
      [{ text: '🗑️ Excluir Produto', callback_data: `${A5_IDS.DELETE_LIST}0` }],
      [{ text: '🔎 Pesquisar Produto', callback_data: A5_IDS.SEARCH_TRIG }],
      [{ text: '🏠 Menu Administrativo', callback_data: admin01.A1_IDS.CB_HOME }],
    ],
  };
  await sendOrEdit(bot, chatId, editMessageId, text, kb);
}

// ═══════════════════════════════════════════════════════════════════════════
// TELAS — LISTAGEM
// ═══════════════════════════════════════════════════════════════════════════

async function showList(bot, chatId, page, filter, editMessageId, search = null) {
  const { rows, total, totalPages } = await listProducts({ page, filter, search });
  if (rows.length === 0) {
    await sendOrEdit(bot, chatId, editMessageId, '📭 Nenhum produto encontrado.', {
      inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]],
    });
    return;
  }
  const titleMap = {
    all: '📋 *TODOS OS PRODUTOS*',
    active: '🟢 *PRODUTOS ATIVOS*',
    inactive: '🟡 *PRODUTOS INATIVOS*',
    nostock: '🔴 *PRODUTOS SEM ESTOQUE*',
  };
  const lines = [titleMap[filter] || titleMap.all, '', `Página ${page + 1}/${totalPages} — Total: ${total}`, ''];
  const kb = [];
  for (const p of rows) {
    const promoTag = p.promo_active ? ' 🏷️PROMO' : '';
    const status = p.active && p.visible ? '🟢' : '🟡';
    lines.push(
      `${status} *${escMd(p.name)}*${promoTag}`,
      `💰 ${fmtBRL(p.price)}  📦 Estoque: ${p.stock}`,
      `🆔 ${p.id}`,
      ''
    );
    kb.push([
      { text: `${status} ${truncate(p.name, 30)}`, callback_data: `${A5_IDS.PRODUCT_PREFIX}${p.id}` },
    ]);
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: `${A5_IDS.LIST}${page - 1}_${filter}` });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: `${A5_IDS.LIST}${page + 1}_${filter}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]);

  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ═══════════════════════════════════════════════════════════════════════════
// TELAS — PERFIL DO PRODUTO
// ═══════════════════════════════════════════════════════════════════════════

async function showProduct(bot, chatId, productId, editMessageId = null) {
  const p = await getProduct(productId);
  if (!p) {
    await bot.sendMessage(chatId, '❌ Produto não encontrado.');
    return;
  }
  const sales = await getProductSalesCount(p.id);
  const promoLine = p.promo_active
    ? `🏷️ Promoção: *${fmtBRL(p.promo_price)}* (de ${fmtBRL(p.original_price || 0)})\n` +
      `📅 Período: ${fmtDate(p.promo_start)} → ${fmtDate(p.promo_end)}`
    : '🏷️ Promoção: _inativa_';

  const lines = [
    '🛍️ *DETALHES DO PRODUTO*',
    '',
    '━━━━━━━━━━━━━━━━━━',
    '',
    `📝 Nome: *${escMd(p.name)}*`,
    `🆔 ID: \`${p.id}\``,
    `📂 Categoria: ${p.category ? escMd(p.category) : '_sem categoria_'}`,
    `🏷️ Tipo: ${p.product_type || 'subscription'}`,
    '',
    `💰 Preço: *${fmtBRL(p.price)}*`,
    promoLine,
    '',
    `📦 Estoque: *${p.stock}*`,
    `👁️ Visível: ${p.visible ? '✅' : '❌'}  |  Ativo: ${p.active ? '✅' : '❌'}`,
    '',
    `🖼️ Imagem: ${p.image_url ? '✅ configurada' : '❌ não configurada'}`,
    `🔗 URL de ativação: ${p.activation_url ? '✅' : '❌'}`,
    `⏳ Validade: ${p.validity_date ? fmtDate(p.validity_date) : '-'}`,
    '',
    `📊 Vendas: *${sales.count}* — ${fmtBRL(sales.total)}`,
    '',
    `📄 Descrição:`,
    `${escMd(p.description || '_(vazia)_')}`,
    '',
    '━━━━━━━━━━━━━━━━━━',
  ];

  const kb = {
    inline_keyboard: [
      [
        { text: '✏️ Editar Nome', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}name_${p.id}` },
        { text: '📄 Descrição', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}description_${p.id}` },
      ],
      [
        { text: '💰 Preço', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}price_${p.id}` },
        { text: '📦 Estoque', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}stock_${p.id}` },
      ],
      [
        { text: '📂 Categoria', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}category_${p.id}` },
        { text: '🖼️ Imagem', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}image_url_${p.id}` },
      ],
      [
        { text: '🏷️ Promoção', callback_data: `${A5_IDS.PROMO_ACTIVATE}${p.id}` },
        { text: '⏳ Validade', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}validity_date_${p.id}` },
      ],
      [
        { text: '🎨 Emoji', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}emoji_${p.id}` },
        { text: '📊 Ordem', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}sort_order_${p.id}` },
      ],
      [
        { text: '🔗 URL Ativação', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}activation_url_${p.id}` },
        { text: '⚙️ Delivery', callback_data: `${A5_IDS.EDIT_FIELD_PREFIX}delivery_config_${p.id}` },
      ],
      [
        { text: p.visible ? '👁️ Ocultar' : '👁️ Tornar Visível', callback_data: `${A5_IDS.TOGGLE_PREFIX}visible_${p.id}` },
        { text: p.active ? '🟢 Desativar' : '🔴 Ativar', callback_data: `${A5_IDS.TOGGLE_PREFIX}active_${p.id}` },
      ],
      [
        { text: '📜 Histórico', callback_data: `${A5_IDS.HISTORY_VIEW}${p.id}` },
        { text: '🗑️ Excluir', callback_data: `${A5_IDS.DELETE_PREFIX}${p.id}` },
      ],
      [{ text: '⬅️ Voltar', callback_data: `${A5_IDS.LIST}0_all` }],
    ],
  };

  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), kb);
}

// ═══════════════════════════════════════════════════════════════════════════
// WIZARD — CADASTRO DE PRODUTO
// ═══════════════════════════════════════════════════════════════════════════

async function startCreateWizard(bot, chatId, admin, editMessageId) {
  await setState(admin.telegram_id, {
    action: 'create_product',
    step: 'name',
    data: {},
  });
  const text = [
    '➕ *NOVO PRODUTO — ETAPA 1/8*',
    '',
    '📝 *Nome do produto*',
    '',
    'Envie o nome do produto (ex.: `Netflix Premium`).',
    '',
    'Digite /cancelar para abortar.',
  ].join('\n');
  await sendOrEdit(bot, chatId, editMessageId, text, {
    inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]],
  });
}

async function handleCreateWizardStep(bot, chatId, admin, text) {
  const state = await getStateData(admin.telegram_id);
  if (!state || state.action !== 'create_product') return false;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(admin.telegram_id);
    await bot.sendMessage(chatId, '❌ Cadastro cancelado.');
    await showMenu(bot, chatId);
    return true;
  }

  const step = state.step;
  const data = { ...(state.data || {}) };

  if (step === 'name') {
    if (text.length < 2 || text.length > 100) {
      await bot.sendMessage(chatId, '⚠️ Nome inválido. Use entre 2 e 100 caracteres.');
      return true;
    }
    data.name = text.trim();
    await setState(admin.telegram_id, { action: 'create_product', step: 'description', data });
    await bot.sendMessage(chatId, '📄 *Etapa 2/8 — Descrição*\n\nEnvie a descrição (ou /pular para omitir).', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '⏭️ Pular', callback_data: A5_IDS.SKIP }]] },
    });
    return true;
  }

  if (step === 'description') {
    data.description = text === '/pular' ? null : text.trim().substring(0, 1000);
    await setState(admin.telegram_id, { action: 'create_product', step: 'price', data });
    await bot.sendMessage(chatId, '💰 *Etapa 3/8 — Preço*\n\nEnvie o preço em reais (ex.: `29.90`).', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]] },
    });
    return true;
  }

  if (step === 'price') {
    const price = parsePrice(text);
    if (price === null || price < 0) {
      await bot.sendMessage(chatId, '⚠️ Preço inválido. Envie um número (ex.: 29.90).');
      return true;
    }
    data.price = price;
    await setState(admin.telegram_id, { action: 'create_product', step: 'stock', data });
    await bot.sendMessage(chatId, '📦 *Etapa 4/8 — Estoque*\n\nEnvie a quantidade disponível (ex.: `10`).', {
      parse_mode: 'Markdown',
    });
    return true;
  }

  if (step === 'stock') {
    const stock = parsePositiveInt(text);
    if (stock === null) {
      await bot.sendMessage(chatId, '⚠️ Quantidade inválida. Envie um número inteiro.');
      return true;
    }
    data.stock = stock;
    await setState(admin.telegram_id, { action: 'create_product', step: 'category', data });
    const cats = await listCategories();
    const rows = cats.map((c) => [{ text: `📂 ${c.name}`, callback_data: `a5_setcat_${c.id}` }]);
    rows.push([{ text: '➖ Sem categoria', callback_data: 'a5_setcat_NONE' }]);
    await bot.sendMessage(chatId, '📂 *Etapa 5/8 — Categoria*\n\nEscolha uma categoria:', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: rows },
    });
    return true;
  }

  if (step === 'image_url') {
    // Vai receber URL ou será pulado
    if (text === '/pular') data.image_url = null;
    else data.image_url = text.trim();
    await advanceAfterImage(bot, chatId, admin, data);
    return true;
  }

  if (step === 'emoji') {
    data.emoji = text.trim().substring(0, 4) || '📦';
    await setState(admin.telegram_id, { action: 'create_product', step: 'confirm', data });
    await showCreatePreview(bot, chatId, data, admin);
    return true;
  }

  return true;
}

async function advanceAfterImage(bot, chatId, admin, data) {
  await setState(admin.telegram_id, { action: 'create_product', step: 'emoji', data });
  await bot.sendMessage(chatId, '🎨 *Etapa 7/8 — Emoji*\n\nEnvie um emoji para o produto (ex.: `🎬`), ou /pular para usar 📦.', {
    parse_mode: 'Markdown',
  });
}

async function showCreatePreview(bot, chatId, data, admin) {
  const lines = [
    '📋 *PRÉVIA DO PRODUTO*',
    '',
    `📝 Nome: *${escMd(data.name)}*`,
    `📄 Descrição: ${data.description ? escMd(truncate(data.description, 200)) : '_vazia_'}`,
    `💰 Preço: *${fmtBRL(data.price)}*`,
    `📦 Estoque: ${data.stock}`,
    `📂 Categoria: ${data.category ? escMd(data.category) : '_sem categoria_'}`,
    `🖼️ Imagem: ${data.image_url ? '✅' : '❌'}`,
    `🎨 Emoji: ${data.emoji || '📦'}`,
    '',
    'Confirmar cadastro?',
  ].join('\n');
  await bot.sendMessage(chatId, lines, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Confirmar', callback_data: A5_IDS.CONFIRM }],
        [{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }],
      ],
    },
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// WIZARD — EDIÇÃO DE CAMPO
// ═══════════════════════════════════════════════════════════════════════════

const FIELD_LABELS = {
  name: 'Nome',
  description: 'Descrição',
  price: 'Preço',
  stock: 'Estoque',
  category: 'Categoria',
  image_url: 'Imagem (URL)',
  activation_url: 'URL de Ativação',
  emoji: 'Emoji',
  sort_order: 'Ordem',
  validity_date: 'Validade (DD/MM/AAAA)',
  product_type: 'Tipo de Produto',
  delivery_config: 'Configuração de Entrega (JSON)',
};

async function startFieldEdit(bot, chatId, admin, field, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) {
    await bot.sendMessage(chatId, '❌ Produto não encontrado.');
    return;
  }
  const current = p[field];
  const label = FIELD_LABELS[field] || field;

  await setState(admin.telegram_id, {
    action: 'edit_field',
    field,
    product_id: productId,
    product_name: p.name,
  });

  const hint =
    field === 'price' ? 'Envie o novo preço (ex.: 29.90).' :
    field === 'stock' ? 'Envie a nova quantidade (número inteiro).' :
    field === 'sort_order' ? 'Envie a nova ordem (número inteiro).' :
    field === 'validity_date' ? 'Envie a data (DD/MM/AAAA ou DD/MM/AAAA HH:MM) ou /limpar para remover.' :
    field === 'category' ? 'Escolha uma categoria abaixo.' :
    field === 'image_url' ? 'Envie a URL da imagem ou /limpar para remover.' :
    field === 'activation_url' ? 'Envie a URL de ativação ou /limpar para remover.' :
    field === 'delivery_config' ? 'Envie um JSON válido (ex.: {"instructions":"..."}).' :
    field === 'description' ? 'Envie a nova descrição.' :
    field === 'emoji' ? 'Envie um emoji.' :
    field === 'product_type' ? 'Envie: `subscription` ou `one_time`.' :
    field === 'name' ? 'Envie o novo nome.' :
    'Envie o novo valor.';

  if (field === 'category') {
    const cats = await listCategories();
    const rows = cats.map((c) => [{ text: `📂 ${c.name}`, callback_data: `a5_setcat_${c.id}` }]);
    rows.push([{ text: '➖ Sem categoria', callback_data: 'a5_setcat_NONE' }]);
    rows.push([{ text: '⬅️ Voltar', callback_data: `${A5_IDS.PRODUCT_PREFIX}${productId}` }]);
    await sendOrEdit(bot, chatId, editMessageId, `📂 *Editar Categoria*\n\nProduto: *${escMd(p.name)}*`, {
      inline_keyboard: rows,
    });
    return;
  }

  const text = [
    `✏️ *EDITAR ${label.toUpperCase()}*`,
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    `🆔 \`${productId}\``,
    '',
    `📌 Valor atual: \`${escMd(current === null || current === undefined ? '(vazio)' : String(current))}\``,
    '',
    hint,
    '',
    'Digite /cancelar para abortar.',
  ].join('\n');

  await sendOrEdit(bot, chatId, editMessageId, text, {
    inline_keyboard: [
      [{ text: '🗑️ Limpar Campo', callback_data: `a5_clear_${field}_${productId}` }],
      [{ text: '⬅️ Voltar', callback_data: `${A5_IDS.PRODUCT_PREFIX}${productId}` }],
    ],
  });
}

async function handleEditFieldText(bot, chatId, admin, text) {
  const state = await getStateData(admin.telegram_id);
  if (!state || state.action !== 'edit_field') return false;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(admin.telegram_id);
    await bot.sendMessage(chatId, '❌ Edição cancelada.');
    await showProduct(bot, chatId, state.product_id);
    return true;
  }

  const { field, product_id } = state;
  let value = text.trim();

  if (text.toLowerCase() === '/limpar') {
    value = null;
  } else if (field === 'price') {
    const p = parsePrice(text);
    if (p === null) return (await bot.sendMessage(chatId, '⚠️ Preço inválido.')), true;
    value = p;
  } else if (field === 'stock') {
    const n = parsePositiveInt(text);
    if (n === null) return (await bot.sendMessage(chatId, '⚠️ Quantidade inválida.')), true;
    value = n;
  } else if (field === 'sort_order') {
    const n = parsePositiveInt(text);
    if (n === null) return (await bot.sendMessage(chatId, '⚠️ Ordem inválida.')), true;
    value = n;
  } else if (field === 'validity_date') {
    const d = parseDateBR(text);
    if (!d) return (await bot.sendMessage(chatId, '⚠️ Data inválida. Use DD/MM/AAAA.')), true;
    value = d.toISOString();
  } else if (field === 'delivery_config') {
    try {
      value = JSON.parse(text);
    } catch {
      return (await bot.sendMessage(chatId, '⚠️ JSON inválido.')), true;
    }
  } else if (field === 'product_type') {
    if (!['subscription', 'one_time'].includes(value)) {
      return (await bot.sendMessage(chatId, '⚠️ Use `subscription` ou `one_time`.')), true;
    }
  }

  const patch = { [field]: value };
  const res = await updateProduct(product_id, patch, admin);
  if (!res.ok) {
    await bot.sendMessage(chatId, '❌ Erro ao salvar: ' + (res.error || 'desconhecido'));
    return true;
  }

  await clearState(admin.telegram_id);
  await bot.sendMessage(chatId, '✅ Alteração salva com sucesso.');
  await showProduct(bot, chatId, product_id);
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
// WIZARD — PROMOÇÃO
// ═══════════════════════════════════════════════════════════════════════════

async function startPromoWizard(bot, chatId, admin, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) {
    await bot.sendMessage(chatId, '❌ Produto não encontrado.');
    return;
  }
  if (p.promo_active) {
    const text = [
      '🏷️ *PROMOÇÃO ATIVA*',
      '',
      `📝 Produto: *${escMd(p.name)}*`,
      `💰 Preço normal: ${fmtBRL(p.original_price || 0)}`,
      `🏷️ Preço promo: *${fmtBRL(p.promo_price)}*`,
      `📅 Início: ${fmtDate(p.promo_start)}`,
      `📅 Fim: ${fmtDate(p.promo_end)}`,
      '',
      'Deseja desativar esta promoção?',
    ].join('\n');
    await sendOrEdit(bot, chatId, editMessageId, text, {
      inline_keyboard: [
        [{ text: '❌ Desativar Promoção', callback_data: `${A5_IDS.PROMO_DEACT}${productId}` }],
        [{ text: '⬅️ Voltar', callback_data: `${A5_IDS.PRODUCT_PREFIX}${productId}` }],
      ],
    });
    return;
  }

  await setState(admin.telegram_id, {
    action: 'promo_wizard',
    step: 'price',
    product_id: productId,
    product_name: p.name,
    original_price: Number(p.price),
  });

  const text = [
    '🏷️ *NOVA PROMOÇÃO — ETAPA 1/3*',
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    `💰 Preço normal: ${fmtBRL(p.price)}`,
    '',
    'Envie o *preço promocional* (deve ser menor que o preço normal):',
  ].join('\n');
  await sendOrEdit(bot, chatId, editMessageId, text, {
    inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]],
  });
}

async function handlePromoWizardStep(bot, chatId, admin, text) {
  const state = await getStateData(admin.telegram_id);
  if (!state || state.action !== 'promo_wizard') return false;

  if (text.toLowerCase() === '/cancelar') {
    await clearState(admin.telegram_id);
    await bot.sendMessage(chatId, '❌ Promoção cancelada.');
    await showProduct(bot, chatId, state.product_id);
    return true;
  }

  const step = state.step;
  const data = { ...state };

  if (step === 'price') {
    const price = parsePrice(text);
    if (price === null) return (await bot.sendMessage(chatId, '⚠️ Preço inválido.')), true;
    if (price >= data.original_price) {
      return (await bot.sendMessage(chatId, `⚠️ Preço promocional deve ser menor que ${fmtBRL(data.original_price)}.`)), true;
    }
    data.promo_price = price;
    data.step = 'start';
    await setState(admin.telegram_id, data);
    await bot.sendMessage(chatId, '📅 *Etapa 2/3 — Início*\n\nEnvie a data de início (DD/MM/AAAA HH:MM) ou envie `agora`.', {
      parse_mode: 'Markdown',
    });
    return true;
  }

  if (step === 'start') {
    let startAt;
    if (text.toLowerCase() === 'agora') startAt = new Date();
    else {
      startAt = parseDateBR(text);
      if (!startAt) return (await bot.sendMessage(chatId, '⚠️ Data inválida.')), true;
    }
    data.promo_start = startAt.toISOString();
    data.step = 'end';
    await setState(admin.telegram_id, data);
    await bot.sendMessage(chatId, '📅 *Etapa 3/3 — Fim*\n\nEnvie a data de encerramento (DD/MM/AAAA HH:MM) ou `/sem-fim` para não expirar.', {
      parse_mode: 'Markdown',
    });
    return true;
  }

  if (step === 'end') {
    let endAt = null;
    if (text.toLowerCase() !== '/sem-fim') {
      endAt = parseDateBR(text);
      if (!endAt) return (await bot.sendMessage(chatId, '⚠️ Data inválida.')), true;
    }
    data.promo_end = endAt ? endAt.toISOString() : null;

    const lines = [
      '📋 *PRÉVIA DA PROMOÇÃO*',
      '',
      `📝 Produto: *${escMd(data.product_name)}*`,
      `💰 Preço normal: ${fmtBRL(data.original_price)}`,
      `🏷️ Preço promo: *${fmtBRL(data.promo_price)}*`,
      `📅 Início: ${fmtDate(data.promo_start)}`,
      `📅 Fim: ${data.promo_end ? fmtDate(data.promo_end) : '_sem expiração_'}`,
      '',
      'Confirmar ativação?',
    ].join('\n');
    data.step = 'confirm';
    await setState(admin.telegram_id, data);
    await bot.sendMessage(chatId, lines, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Ativar Promoção', callback_data: A5_IDS.CONFIRM }],
          [{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }],
        ],
      },
    });
    return true;
  }

  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
// CATEGORIAS — TELAS
// ═══════════════════════════════════════════════════════════════════════════

async function showCategories(bot, chatId, editMessageId) {
  const cats = await listCategories();
  const lines = ['🏷️ *GERENCIAR CATEGORIAS*', ''];
  if (cats.length === 0) lines.push('_Nenhuma categoria cadastrada._');
  else {
    for (const c of cats) {
      const status = c.active ? '🟢' : '🟡';
      lines.push(`${status} *${escMd(c.name)}*`, `🆔 \`${c.id}\``, '');
    }
  }
  const kb = [[{ text: '➕ Nova Categoria', callback_data: A5_IDS.CAT_NEW }]];
  for (const c of cats) {
    kb.push([{ text: `✏️ ${truncate(c.name, 25)}`, callback_data: `${A5_IDS.CAT_EDIT}${c.id}` }]);
  }
  kb.push([{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

async function showCategoryEdit(bot, chatId, catId, editMessageId) {
  const c = await getCategory(catId);
  if (!c) {
    await bot.sendMessage(chatId, '❌ Categoria não encontrada.');
    return;
  }
  const countRes = await getPool().query(
    'SELECT COUNT(*)::int AS c FROM m3_products WHERE category = $1 AND deleted = FALSE',
    [c.name]
  );
  const count = countRes.rows[0].c;

  const lines = [
    '🏷️ *CATEGORIA*',
    '',
    `📝 Nome: *${escMd(c.name)}*`,
    `🆔 \`${c.id}\``,
    `📄 Descrição: ${c.description ? escMd(c.description) : '_vazia_'}`,
    `🖼️ Imagem: ${c.image_url ? '✅' : '❌'}`,
    `📊 Ordem: ${c.sort_order}`,
    `🟢 Ativa: ${c.active ? '✅' : '❌'}`,
    `📦 Produtos: ${count}`,
  ].join('\n');

  await sendOrEdit(bot, chatId, editMessageId, lines, {
    inline_keyboard: [
      [
        { text: '✏️ Nome', callback_data: `a5_ce_name_${c.id}` },
        { text: '📄 Descrição', callback_data: `a5_ce_desc_${c.id}` },
      ],
      [
        { text: '🖼️ Imagem', callback_data: `a5_ce_img_${c.id}` },
        { text: '📊 Ordem', callback_data: `a5_ce_ord_${c.id}` },
      ],
      [{ text: c.active ? '🟡 Desativar' : '🟢 Ativar', callback_data: `a5_ce_tgl_${c.id}` }],
      [{ text: '🗑️ Excluir Categoria', callback_data: `${A5_IDS.CAT_DEL}${c.id}` }],
      [{ text: '⬅️ Voltar', callback_data: A5_IDS.CAT_LIST }],
    ],
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// HISTÓRICO
// ═══════════════════════════════════════════════════════════════════════════

async function showHistory(bot, chatId, itemType, itemId, editMessageId) {
  const r = await getPool().query(
    `SELECT * FROM admin_5_history
     WHERE item_type = $1 AND item_id = $2
     ORDER BY created_at DESC LIMIT 20`,
    [itemType, String(itemId)]
  );
  const lines = [`📜 *HISTÓRICO — ${itemType} ${itemId}*`, ''];
  if (r.rows.length === 0) lines.push('_Nenhuma alteração registrada._');
  else {
    for (const h of r.rows) {
      lines.push(
        `${fmtDate(h.created_at)} — *${h.admin_name || 'Admin'}*`,
        `⚙️ ${h.operation}`,
        ''
      );
    }
  }
  const kb =
    itemType === 'product'
      ? [[{ text: '⬅️ Voltar ao Produto', callback_data: `${A5_IDS.PRODUCT_PREFIX}${itemId}` }]]
      : [[{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]];
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

// ═══════════════════════════════════════════════════════════════════════════
// EXCLUSÃO
// ═══════════════════════════════════════════════════════════════════════════

async function showDeleteList(bot, chatId, page, editMessageId) {
  const { rows, total, totalPages } = await listProducts({ page, filter: 'all' });
  if (rows.length === 0) {
    await sendOrEdit(bot, chatId, editMessageId, '📭 Nenhum produto para excluir.', {
      inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]],
    });
    return;
  }
  const lines = ['🗑️ *EXCLUIR PRODUTO*', '', 'Selecione o produto:', ''];
  const kb = [];
  for (const p of rows) {
    lines.push(`• ${escMd(p.name)} — 🆔 \`${p.id}\``);
    kb.push([{ text: `🗑️ ${truncate(p.name, 30)}`, callback_data: `${A5_IDS.DELETE_PREFIX}${p.id}` }]);
  }
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Ant.', callback_data: `${A5_IDS.DELETE_LIST}${page - 1}` });
  if (page < totalPages - 1) nav.push({ text: 'Próx. ➡️', callback_data: `${A5_IDS.DELETE_LIST}${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]);
  await sendOrEdit(bot, chatId, editMessageId, lines.join('\n'), { inline_keyboard: kb });
}

async function showDeleteConfirm(bot, chatId, productId, editMessageId) {
  const p = await getProduct(productId);
  if (!p) {
    await bot.sendMessage(chatId, '❌ Produto não encontrado.');
    return;
  }
  const sales = await getProductSalesCount(productId);

  const lines = [
    '⚠️ *CONFIRMAR EXCLUSÃO*',
    '',
    `📝 Produto: *${escMd(p.name)}*`,
    `🆔 \`${productId}\``,
    `💰 Preço: ${fmtBRL(p.price)}`,
    `📦 Estoque: ${p.stock}`,
    '',
    sales.count > 0
      ? `📊 *Atenção:* Este produto possui *${sales.count}* venda(s) relacionada(s).\n` +
        `A exclusão fará uma desativação segura (soft delete) preservando o histórico financeiro.`
      : `✅ Nenhuma venda relacionada. O produto pode ser excluído permanentemente.`,
    '',
    'Confirmar exclusão?',
  ].join('\n');

  await sendOrEdit(bot, chatId, editMessageId, lines, {
    inline_keyboard: [
      [
        { text: '✅ Confirmar Exclusão', callback_data: `${A5_IDS.DEL_CONFIRM}${productId}` },
        { text: '❌ Cancelar', callback_data: `${A5_IDS.PRODUCT_PREFIX}${productId}` },
      ],
    ],
  });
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

  // Entrada
  if (data === A5_IDS.MENU || data === 'adm_5') {
    await clearState(telegramId);
    await showMenu(bot, chatId, messageId);
    return true;
  }

  // Novo produto
  if (data === A5_IDS.NEW) {
    await startCreateWizard(bot, chatId, admin, messageId);
    return true;
  }

  // Cancelar
  if (data === A5_IDS.CANCEL) {
    await clearState(telegramId);
    await bot.sendMessage(chatId, '❌ Operação cancelada.');
    await showMenu(bot, chatId);
    return true;
  }

  // Pular (skip) em wizard de cadastro
  if (data === A5_IDS.SKIP) {
    const state = await getStateData(telegramId);
    if (state && state.action === 'create_product') {
      const step = state.step;
      const d = { ...(state.data || {}) };
      if (step === 'description') d.description = null;
      else if (step === 'image_url') d.image_url = null;
      else if (step === 'emoji') d.emoji = '📦';

      if (step === 'description') {
        await setState(telegramId, { action: 'create_product', step: 'price', data: d });
        await bot.sendMessage(chatId, '💰 *Etapa 3/8 — Preço*\n\nEnvie o preço (ex.: `29.90`).', { parse_mode: 'Markdown' });
      } else if (step === 'image_url') {
        await advanceAfterImage(bot, chatId, admin, d);
      } else if (step === 'emoji') {
        await setState(telegramId, { action: 'create_product', step: 'confirm', data: d });
        await showCreatePreview(bot, chatId, d, admin);
      }
    }
    return true;
  }

  // Confirmar cadastro de produto
  if (data === A5_IDS.CONFIRM) {
    const state = await getStateData(telegramId);
    if (!state) return true;

    if (state.action === 'create_product' && state.step === 'confirm') {
      const d = state.data || {};
      try {
        const product = await createProduct(d, admin);
        await clearState(telegramId);
        await bot.sendMessage(
          chatId,
          `✅ *Produto cadastrado com sucesso!*\n\n📝 *${escMd(product.name)}*\n🆔 \`${product.id}\``,
          { parse_mode: 'Markdown' }
        );
        await showProduct(bot, chatId, product.id);
      } catch (err) {
        await bot.sendMessage(chatId, `❌ Erro ao cadastrar: ${err.message}`);
      }
      return true;
    }

    if (state.action === 'promo_wizard' && state.step === 'confirm') {
      const res = await activatePromo(
        state.product_id,
        state.promo_price,
        state.promo_start ? new Date(state.promo_start) : null,
        state.promo_end ? new Date(state.promo_end) : null,
        admin
      );
      await clearState(telegramId);
      if (!res.ok) {
        await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
        return true;
      }
      await bot.sendMessage(chatId, '✅ *Promoção ativada com sucesso!*', { parse_mode: 'Markdown' });
      await showProduct(bot, chatId, state.product_id);
      return true;
    }

    return true;
  }

  // Listagem
  if (data.startsWith(A5_IDS.LIST)) {
    const rest = data.slice(A5_IDS.LIST.length);
    const [pStr, filter] = rest.split('_');
    const page = parseInt(pStr, 10) || 0;
    await showList(bot, chatId, page, filter || 'all', messageId);
    return true;
  }

  // Produto individual
  if (data.startsWith(A5_IDS.PRODUCT_PREFIX)) {
    const pid = data.slice(A5_IDS.PRODUCT_PREFIX.length);
    await showProduct(bot, chatId, pid, messageId);
    return true;
  }

  // Edição de campo
  if (data.startsWith(A5_IDS.EDIT_FIELD_PREFIX)) {
    const rest = data.slice(A5_IDS.EDIT_FIELD_PREFIX.length);
    const idx = rest.indexOf('_');
    // formato: <field>_<product_id>  (mas field pode conter _ também)
    // Estratégia: procurar o prefixo mais longo que corresponde a um field conhecido
    const knownFields = Object.keys(FIELD_LABELS).sort((a, b) => b.length - a.length);
    let field = null;
    let pid = null;
    for (const f of knownFields) {
      if (rest.startsWith(f + '_')) {
        field = f;
        pid = rest.slice(f.length + 1);
        break;
      }
    }
    if (!field) return false;
    await startFieldEdit(bot, chatId, admin, field, pid, messageId);
    return true;
  }

  // Toggle visible/active
  if (data.startsWith(A5_IDS.TOGGLE_PREFIX)) {
    const rest = data.slice(A5_IDS.TOGGLE_PREFIX.length);
    const idx = rest.indexOf('_');
    const field = rest.slice(0, idx);
    const pid = rest.slice(idx + 1);
    const p = await getProduct(pid);
    if (!p) {
      await bot.sendMessage(chatId, '❌ Produto não encontrado.');
      return true;
    }
    const newVal = !p[field];
    await updateProduct(pid, { [field]: newVal }, admin);
    await showProduct(bot, chatId, pid, messageId);
    return true;
  }

  // Limpar campo
  if (data.startsWith('a5_clear_')) {
    const rest = data.slice('a5_clear_'.length);
    const knownFields = Object.keys(FIELD_LABELS).sort((a, b) => b.length - a.length);
    let field = null;
    let pid = null;
    for (const f of knownFields) {
      if (rest.startsWith(f + '_')) {
        field = f;
        pid = rest.slice(f.length + 1);
        break;
      }
    }
    if (!field) return false;
    await updateProduct(pid, { [field]: null }, admin);
    await clearState(telegramId);
    await bot.sendMessage(chatId, '✅ Campo limpo com sucesso.');
    await showProduct(bot, chatId, pid);
    return true;
  }

  // Setar categoria (via callback de seleção)
  if (data.startsWith('a5_setcat_')) {
    const catId = data.slice('a5_setcat_'.length);
    const state = await getStateData(telegramId);
    if (!state) return true;

    let catName = null;
    if (catId !== 'NONE') {
      const c = await getCategory(catId);
      if (!c) {
        await bot.sendMessage(chatId, '❌ Categoria não encontrada.');
        return true;
      }
      catName = c.name;
    }

    if (state.action === 'create_product') {
      const d = { ...(state.data || {}), category: catName };
      await setState(telegramId, { action: 'create_product', step: 'image_url', data: d });
      await bot.sendMessage(
        chatId,
        '🖼️ *Etapa 6/8 — Imagem*\n\nEnvie a URL da imagem (ou /pular para omitir).',
        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '⏭️ Pular', callback_data: A5_IDS.SKIP }]] } }
      );
      return true;
    }

    if (state.action === 'edit_field' && state.field === 'category') {
      await updateProduct(state.product_id, { category: catName }, admin);
      await clearState(telegramId);
      await bot.sendMessage(chatId, '✅ Categoria atualizada.');
      await showProduct(bot, chatId, state.product_id);
      return true;
    }

    return true;
  }

  // Categorias
  if (data === A5_IDS.CAT_LIST) {
    await showCategories(bot, chatId, messageId);
    return true;
  }
  if (data === A5_IDS.CAT_NEW) {
    await setState(telegramId, { action: 'create_category', step: 'name' });
    await sendOrEdit(bot, chatId, messageId,
      '➕ *NOVA CATEGORIA — ETAPA 1/3*\n\n📝 Envie o *nome* da categoria.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A5_IDS.CAT_EDIT)) {
    const cid = data.slice(A5_IDS.CAT_EDIT.length);
    await showCategoryEdit(bot, chatId, cid, messageId);
    return true;
  }
  if (data.startsWith('a5_ce_')) {
    const rest = data.slice('a5_ce_'.length);
    const idx = rest.indexOf('_');
    const action = rest.slice(0, idx);
    const cid = rest.slice(idx + 1);
    if (action === 'tgl') {
      const c = await getCategory(cid);
      if (!c) return true;
      await updateCategory(cid, { active: !c.active }, admin);
      await showCategoryEdit(bot, chatId, cid, messageId);
      return true;
    }
    const fieldMap = { name: 'name', desc: 'description', img: 'image_url', ord: 'sort_order' };
    const field = fieldMap[action];
    if (!field) return true;
    await setState(telegramId, { action: 'edit_category_field', field, cat_id: cid });
    const label = field === 'name' ? 'Nome' : field === 'description' ? 'Descrição' : field === 'image_url' ? 'Imagem (URL)' : 'Ordem';
    await sendOrEdit(bot, chatId, messageId,
      `✏️ *EDITAR ${label.toUpperCase()}*\n\nEnvie o novo valor ou /cancelar.`,
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]] }
    );
    return true;
  }
  if (data.startsWith(A5_IDS.CAT_DEL)) {
    const cid = data.slice(A5_IDS.CAT_DEL.length);
    const c = await getCategory(cid);
    if (!c) return true;
    await sendOrEdit(bot, chatId, messageId,
      `⚠️ *Excluir categoria "${escMd(c.name)}"?*\n\nProdutos associados serão desvinculados (a categoria deles ficará vazia).`,
      {
        inline_keyboard: [
          [
            { text: '✅ Confirmar', callback_data: `a5_catdelok_${cid}` },
            { text: '❌ Cancelar', callback_data: `${A5_IDS.CAT_EDIT}${cid}` },
          ],
        ],
      }
    );
    return true;
  }
  if (data.startsWith('a5_catdelok_')) {
    const cid = data.slice('a5_catdelok_'.length);
    const res = await deleteCategory(cid, admin);
    if (res.ok) {
      await bot.sendMessage(chatId, `✅ Categoria excluída. Produtos desvinculados: ${res.unlinkedProducts}.`);
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showCategories(bot, chatId);
    return true;
  }

  // Promoções
  if (data === A5_IDS.PROMO_LIST) {
    const { rows } = await listProducts({ page: 0, filter: 'all' });
    const kb = rows.slice(0, 10).map((p) => [
      { text: `${p.promo_active ? '🏷️' : '💰'} ${truncate(p.name, 30)}`, callback_data: `${A5_IDS.PROMO_ACTIVATE}${p.id}` },
    ]);
    kb.push([{ text: '⬅️ Voltar', callback_data: A5_IDS.MENU }]);
    await sendOrEdit(bot, chatId, messageId,
      '💰 *PROMOÇÕES*\n\nSelecione um produto para configurar promoção:',
      { inline_keyboard: kb }
    );
    return true;
  }
  if (data.startsWith(A5_IDS.PROMO_ACTIVATE)) {
    const pid = data.slice(A5_IDS.PROMO_ACTIVATE.length);
    await startPromoWizard(bot, chatId, admin, pid, messageId);
    return true;
  }
  if (data.startsWith(A5_IDS.PROMO_DEACT)) {
    const pid = data.slice(A5_IDS.PROMO_DEACT.length);
    const res = await deactivatePromo(pid, admin);
    if (res.ok) {
      await bot.sendMessage(chatId, '✅ Promoção desativada.');
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showProduct(bot, chatId, pid);
    return true;
  }

  // Exclusão
  if (data.startsWith(A5_IDS.DELETE_LIST)) {
    const page = parseInt(data.slice(A5_IDS.DELETE_LIST.length), 10) || 0;
    await showDeleteList(bot, chatId, page, messageId);
    return true;
  }
  if (data.startsWith(A5_IDS.DELETE_PREFIX) && !data.startsWith(A5_IDS.DELETE_LIST)) {
    const pid = data.slice(A5_IDS.DELETE_PREFIX.length);
    await showDeleteConfirm(bot, chatId, pid, messageId);
    return true;
  }
  if (data.startsWith(A5_IDS.DEL_CONFIRM)) {
    const pid = data.slice(A5_IDS.DEL_CONFIRM.length);
    const res = await deleteProduct(pid, admin);
    if (res.ok) {
      const modeMsg = res.mode === 'soft'
        ? `✅ Produto desativado (soft delete). Vendas preservadas: ${res.salesCount}.`
        : '✅ Produto excluído permanentemente.';
      await bot.sendMessage(chatId, modeMsg);
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error}`);
    }
    await showMenu(bot, chatId);
    return true;
  }

  // Histórico
  if (data.startsWith(A5_IDS.HISTORY_VIEW)) {
    const pid = data.slice(A5_IDS.HISTORY_VIEW.length);
    await showHistory(bot, chatId, 'product', pid, messageId);
    return true;
  }

  // Pesquisa
  if (data === A5_IDS.SEARCH_TRIG) {
    await setState(telegramId, { action: 'awaiting_search' });
    await sendOrEdit(bot, chatId, messageId,
      '🔎 *PESQUISAR PRODUTO*\n\nEnvie o nome ou ID do produto.',
      { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: A5_IDS.CANCEL }]] }
    );
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// HANDLER — MENSAGENS (TEXTO / FOTO)
// ═══════════════════════════════════════════════════════════════════════════

async function onMessage(bot, msg, admin) {
  if (!msg?.chat?.id || !msg.from?.id) return false;
  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = (msg.text || '').trim();

  if (!admin01.hasPermission(admin, PERM)) return false;

  const state = await getStateData(telegramId);
  if (!state || !state.action) return false;

  // Se recebeu uma foto no wizard de cadastro → usar como imagem
  if (msg.photo && state.action === 'create_product' && state.step === 'image_url') {
    try {
      const photo = msg.photo[msg.photo.length - 1];
      const file = await bot.getFile(photo.file_id);
      const fileUrl = `https://api.telegram.org/file/bot${bot.token}/${file.file_path}`;
      const d = { ...(state.data || {}), image_url: fileUrl };
      await advanceAfterImage(bot, chatId, admin, d);
    } catch (err) {
      await bot.sendMessage(chatId, `⚠️ Erro ao processar imagem: ${err.message}`);
    }
    return true;
  }

  // Wizard de criação de produto
  if (state.action === 'create_product') {
    return await handleCreateWizardStep(bot, chatId, admin, text);
  }

  // Wizard de edição de campo
  if (state.action === 'edit_field') {
    return await handleEditFieldText(bot, chatId, admin, text);
  }

  // Wizard de promoção
  if (state.action === 'promo_wizard') {
    return await handlePromoWizardStep(bot, chatId, admin, text);
  }

  // Wizard de criação de categoria
  if (state.action === 'create_category') {
    if (text.toLowerCase() === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Categoria cancelada.');
      await showCategories(bot, chatId);
      return true;
    }
    if (state.step === 'name') {
      if (text.length < 2 || text.length > 60) {
        await bot.sendMessage(chatId, '⚠️ Nome deve ter entre 2 e 60 caracteres.');
        return true;
      }
      await setState(telegramId, { action: 'create_category', step: 'description', data: { name: text.trim() } });
      await bot.sendMessage(chatId, '📄 *Etapa 2/3 — Descrição*\n\nEnvie a descrição ou /pular.', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '⏭️ Pular', callback_data: A5_IDS.SKIP }]] },
      });
      return true;
    }
    if (state.step === 'description') {
      const d = { ...(state.data || {}) };
      d.description = text === '/pular' ? null : text.trim();
      d.sort_order = 0;
      const res = await createCategory(d, admin);
      await clearState(telegramId);
      if (res.ok) {
        await bot.sendMessage(chatId, `✅ Categoria *${escMd(res.category.name)}* criada!`, { parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, `❌ Erro: ${res.error === 'duplicate_name' ? 'Nome duplicado.' : res.error}`);
      }
      await showCategories(bot, chatId);
      return true;
    }
    return true;
  }

  // Skip de categoria
  if (state.action === 'create_category' && text.toLowerCase() === '/pular') {
    return await onMessage(bot, msg, admin);
  }

  // Edição de campo de categoria
  if (state.action === 'edit_category_field') {
    if (text.toLowerCase() === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Cancelado.');
      await showCategoryEdit(bot, chatId, state.cat_id);
      return true;
    }
    let value = text;
    if (state.field === 'sort_order') {
      const n = parsePositiveInt(text);
      if (n === null) { await bot.sendMessage(chatId, '⚠️ Número inválido.'); return true; }
      value = n;
    }
    const res = await updateCategory(state.cat_id, { [state.field]: value }, admin);
    await clearState(telegramId);
    if (res.ok) {
      await bot.sendMessage(chatId, '✅ Categoria atualizada.');
    } else {
      await bot.sendMessage(chatId, `❌ Erro: ${res.error === 'duplicate_name' ? 'Nome duplicado.' : res.error}`);
    }
    await showCategoryEdit(bot, chatId, state.cat_id);
    return true;
  }

  // Pesquisa de produto
  if (state.action === 'awaiting_search') {
    if (text.toLowerCase() === '/cancelar') {
      await clearState(telegramId);
      await bot.sendMessage(chatId, '❌ Pesquisa cancelada.');
      await showMenu(bot, chatId);
      return true;
    }
    await clearState(telegramId);
    await showList(bot, chatId, 0, 'all', null, text);
    return true;
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// CICLO DE VIDA
// ═══════════════════════════════════════════════════════════════════════════

let _booted = false;

async function init() {
  if (_booted) return;
  await initSchema();
  startPromoWatcher();
  _booted = true;
  console.log('[ADMIN5] Módulo 5 (Produtos) inicializado.');
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

module.exports = {
  A5_IDS,
  init,
  onCallback,
  onMessage,

  // Produto
  getProduct,
  listProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  getProductSalesCount,

  // Promoção
  activatePromo,
  deactivatePromo,
  processExpiredPromos,

  // Categoria
  listCategories,
  getCategory,
  createCategory,
  updateCategory,
  deleteCategory,

  // Utils
  fmtBRL,
  fmtDate,
  escMd,
};

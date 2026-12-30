'use strict';

// ============================================================================
// MÓDULO 8 — NOTIFICAÇÕES AUTOMÁTICAS NO CANAL
// Dependências: pg, crypto (nativo)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1), Módulo 3 (m3_purchases, m3_products),
//   Módulo 7 (reposição de estoque — chamada externa via notifyRestock)
//   Módulo 12 (Painel Admin — configura chaves m8_configs)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');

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

  // Extras em tabelas existentes (não destrutivo)
  try { await db.query(`ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS validity_date TIMESTAMPTZ`); }
  catch (e) { /* tabela pode não existir ainda */ }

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

    CREATE TABLE IF NOT EXISTS m8_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M8_IDS = {
  MSG_RESTOCK_NOTIFY: 'm8_msg_restock_notify',
  MSG_PURCHASE_NOTIFY: 'm8_msg_purchase_notify',

  BTN_BUY_NOW: 'm8_btn_buy_now',
  BTN_OPEN_STORE: 'm8_btn_open_store',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M8_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  channelJid: null,
  buyNowUrl: null,
  openStoreUrl: null,
  privacyMode: 'masked', // 'full' | 'masked'
  restockEnabled: true,
  purchaseEnabled: true,
  messages: {
    [M8_IDS.MSG_RESTOCK_NOTIFY]: {
      body:
        '📦 PRODUTO DISPONÍVEL / ESTOQUE ABASTECIDO!\n\n' +
        '🛍️ Produto: {NOME_SERVIÇO}\n' +
        '💰 Valor: R$ {VALOR}\n' +
        '📦 Estoque: {ESTOQUE}\n' +
        '📅 Data: {DATA_ABASTECIMENTO}\n' +
        '⏳ Validade: {DATA_VALIDADE}\n\n' +
        '━━━━━━━━━━━━━━━━━━\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M8_IDS.MSG_PURCHASE_NOTIFY]: {
      body:
        '🎉 NOVA COMPRA REALIZADA!\n\n' +
        '👤 Cliente: {nome_do_zap}\n' +
        '🛍️ Produto: {NOME_SERVIÇO}\n' +
        '💰 Valor: R$ {VALOR}\n' +
        '📅 Data: {DATA_COMPRA}\n\n' +
        '━━━━━━━━━━━━━━━━━━\n\n' +
        '{NOME_DA_LOJA}',
    },
  },
  buttons: {
    [M8_IDS.BTN_BUY_NOW]: { name: '🛒 Comprar Agora', type: 'cta_url', urlKey: 'buyNowUrl', active: true },
    [M8_IDS.BTN_OPEN_STORE]: { name: '🔗 Comprar Também / Abrir Loja', type: 'cta_url', urlKey: 'openStoreUrl', active: true },
  },
};

// ----------------------------------------------------------------------------
// CONFIG LOADER
// ----------------------------------------------------------------------------

let _configCache = null;
let _configCacheTime = 0;
const CONFIG_TTL = 30000;

async function loadConfig() {
  const now = Date.now();
  if (_configCache && now - _configCacheTime < CONFIG_TTL) return _configCache;
  let root = null;
  let messages = null;
  let buttons = null;
  try {
    const db = getPool();
    const res = await db.query(
      `SELECT key, value FROM m8_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M8] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M8_DEFAULT_CONFIG));
  if (root) Object.assign(merged, root);
  if (messages) merged.messages = { ...merged.messages, ...messages };
  if (buttons) merged.buttons = { ...merged.buttons, ...buttons };
  _configCache = merged;
  _configCacheTime = now;
  return merged;
}

function invalidateConfigCache() {
  _configCache = null;
  _configCacheTime = 0;
}

// ----------------------------------------------------------------------------
// INTEGRAÇÃO COM MÓDULO 1
// ----------------------------------------------------------------------------

let _m1 = null;
function bindM1(m1Module) { _m1 = m1Module; }
function m1() {
  if (!_m1) throw new Error('[M8] Módulo 1 não vinculado. Chame bindM1(require("./membro_01")).');
  return _m1;
}

const renderTemplate = (tpl, vars) => m1().renderTemplate(tpl, vars);

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

function formatBRL(value) {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

function formatDateBR(date) {
  if (!date) return '-';
  try {
    return new Date(date).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return String(date);
  }
}

function isValidUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function maskName(name) {
  if (!name || typeof name !== 'string') return 'Cliente';
  const parts = name.trim().split(/\s+/);
  return parts
    .map((part) => {
      if (part.length <= 2) return part;
      const visible = part.slice(0, 2);
      return visible + '*'.repeat(Math.max(2, part.length - 2));
    })
    .join(' ');
}

function applyPrivacy(name, config) {
  if (!name) return 'Cliente';
  const mode = (config.privacyMode || 'masked').toLowerCase();
  if (mode === 'full') return String(name);
  return maskName(String(name));
}

// ----------------------------------------------------------------------------
// PUBLICAÇÃO NO CANAL
// ----------------------------------------------------------------------------

async function publishToChannel(sock, channelJid, payload) {
  if (!channelJid) throw new Error('Canal não configurado');
  if (!sock || typeof sock.sendMessage !== 'function') {
    throw new Error('Socket WhatsApp indisponível');
  }
  // Baileys: envio para newsletter (canal) via sendMessage com jid @newsletter
  const res = await sock.sendMessage(channelJid, payload);
  if (!res) throw new Error('Sem resposta do envio');
  return res;
}

// ----------------------------------------------------------------------------
// CONTROLE DE DUPLICIDADE
// ----------------------------------------------------------------------------

async function acquireEventLock(eventKey, eventType, meta) {
  const db = getPool();
  try {
    const res = await db.query(
      `INSERT INTO m8_published (event_key, event_type, product_id, purchase_id, status, attempts)
       VALUES ($1, $2, $3, $4, 'pending', 0)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING event_key`,
      [eventKey, eventType, meta.productId || null, meta.purchaseId || null]
    );
    return res.rowCount > 0;
  } catch (err) {
    console.error('[M8] Erro ao adquirir lock de evento:', err.message);
    return false;
  }
}

async function markPublished(eventKey, channelJid) {
  const db = getPool();
  await db.query(
    `UPDATE m8_published
     SET status = 'published', published_at = NOW(), channel_jid = $2, updated_at = NOW()
     WHERE event_key = $1`,
    [eventKey, channelJid]
  );
}

async function markFailed(eventKey, errorMsg) {
  const db = getPool();
  await db.query(
    `UPDATE m8_published
     SET status = 'failed', attempts = attempts + 1, last_error = $2, updated_at = NOW()
     WHERE event_key = $1`,
    [eventKey, String(errorMsg || '').substring(0, 500)]
  );
}

async function isAlreadyPublished(eventKey) {
  const db = getPool();
  const res = await db.query(
    'SELECT status FROM m8_published WHERE event_key = $1',
    [eventKey]
  );
  return res.rows[0]?.status === 'published';
}

// ----------------------------------------------------------------------------
// NOTIFICAÇÃO 1 — ABASTECIMENTO DE ESTOQUE
// ----------------------------------------------------------------------------

async function getProduct(productId) {
  const db = getPool();
  try {
    const res = await db.query(
      'SELECT id, name, price, stock, active, visible, validity_date, updated_at FROM m3_products WHERE id = $1',
      [productId]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.error('[M8] Erro ao consultar produto:', err.message);
    return null;
  }
}

async function notifyRestock(sock, { productId, restockAt, validityDate } = {}) {
  const config = await loadConfig();

  if (!config.restockEnabled) {
    return { skipped: true, reason: 'disabled' };
  }
  if (!config.channelJid) {
    console.warn('[M8] Canal não configurado — notificação de abastecimento ignorada.');
    return { skipped: true, reason: 'no_channel' };
  }

  const product = await getProduct(productId);
  if (!product) {
    console.warn(`[M8] Produto ${productId} não encontrado — notificação ignorada.`);
    return { skipped: true, reason: 'product_not_found' };
  }
  if (!product.active || !product.visible) {
    return { skipped: true, reason: 'product_inactive' };
  }
  if (Number(product.stock) <= 0) {
    return { skipped: true, reason: 'no_stock' };
  }

  const restockDate = restockAt ? new Date(restockAt) : new Date();
  const validity = validityDate
    ? new Date(validityDate)
    : (product.validity_date ? new Date(product.validity_date) : null);

  // Identificador único do evento (produto + estoque + data de reposição)
  const hash = crypto
    .createHash('md5')
    .update(`${product.id}|${product.stock}|${restockDate.toISOString()}`)
    .digest('hex');
  const eventKey = `restock_${product.id}_${hash}`;

  if (await isAlreadyPublished(eventKey)) {
    return { skipped: true, reason: 'duplicate' };
  }

  const lock = await acquireEventLock(eventKey, 'restock', { productId: product.id });
  if (!lock) {
    return { skipped: true, reason: 'lock_failed' };
  }

  const msg = config.messages[M8_IDS.MSG_RESTOCK_NOTIFY];
  const body = renderTemplate(msg.body, {
    NOME_SERVIÇO: product.name,
    VALOR: formatBRL(product.price),
    ESTOQUE: product.stock,
    DATA_ABASTECIMENTO: formatDateBR(restockDate),
    DATA_VALIDADE: validity ? formatDateBR(validity) : '-',
    NOME_DA_LOJA: config.storeName,
  });

  const buyCfg = config.buttons[M8_IDS.BTN_BUY_NOW];
  const buyUrl = buyCfg.url || (buyCfg.urlKey ? config[buyCfg.urlKey] : null);

  const interactiveButtons = [];
  if (isValidUrl(buyUrl)) {
    interactiveButtons.push({
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: buyCfg.name || '🛒 Comprar Agora',
        url: buyUrl,
        merchant_url: buyUrl,
      }),
    });
  } else {
    console.warn('[M8] buyNowUrl inválida/ausente — botão será omitido.');
  }

  try {
    await publishToChannel(sock, config.channelJid, {
      text: body,
      footer: config.storeName,
      interactiveButtons,
    });
    await markPublished(eventKey, config.channelJid);
    return { published: true, eventKey };
  } catch (err) {
    console.error('[M8] Falha ao publicar abastecimento:', err.message);
    await markFailed(eventKey, err.message);
    return { published: false, error: err.message };
  }
}

// ----------------------------------------------------------------------------
// NOTIFICAÇÃO 2 — COMPRA REALIZADA
// ----------------------------------------------------------------------------

async function getPurchase(purchaseId) {
  const db = getPool();
  try {
    const res = await db.query(
      'SELECT id, jid, product_id, product_name, price_paid, status, created_at FROM m3_purchases WHERE id = $1',
      [purchaseId]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.error('[M8] Erro ao consultar compra:', err.message);
    return null;
  }
}

async function getCustomerName(jid) {
  const db = getPool();
  try {
    const res = await db.query(
      'SELECT push_name FROM users WHERE jid = $1',
      [String(jid).replace(/:\d+@/, '@')]
    );
    return res.rows[0]?.push_name || 'Cliente';
  } catch (err) {
    console.error('[M8] Erro ao consultar nome do cliente:', err.message);
    return 'Cliente';
  }
}

async function notifyPurchase(sock, { purchaseId } = {}) {
  const config = await loadConfig();

  if (!config.purchaseEnabled) {
    return { skipped: true, reason: 'disabled' };
  }
  if (!config.channelJid) {
    console.warn('[M8] Canal não configurado — notificação de compra ignorada.');
    return { skipped: true, reason: 'no_channel' };
  }

  const purchase = await getPurchase(purchaseId);
  if (!purchase) {
    console.warn(`[M8] Compra ${purchaseId} não encontrada — notificação ignorada.`);
    return { skipped: true, reason: 'purchase_not_found' };
  }

  // Não publicar compras canceladas/não concluídas
  const st = String(purchase.status || '').toLowerCase();
  if (st === 'cancelled' || st === 'canceled' || st === 'refunded' || st === 'failed') {
    return { skipped: true, reason: 'invalid_status' };
  }

  const eventKey = `purchase_${purchase.id}`;
  if (await isAlreadyPublished(eventKey)) {
    return { skipped: true, reason: 'duplicate' };
  }

  const lock = await acquireEventLock(eventKey, 'purchase', { purchaseId: purchase.id });
  if (!lock) {
    return { skipped: true, reason: 'lock_failed' };
  }

  const rawName = await getCustomerName(purchase.jid);
  const customerName = applyPrivacy(rawName, config);

  const msg = config.messages[M8_IDS.MSG_PURCHASE_NOTIFY];
  const body = renderTemplate(msg.body, {
    nome_do_zap: customerName,
    NOME_SERVIÇO: purchase.product_name,
    VALOR: formatBRL(purchase.price_paid),
    DATA_COMPRA: formatDateBR(purchase.created_at),
    NOME_DA_LOJA: config.storeName,
  });

  const storeCfg = config.buttons[M8_IDS.BTN_OPEN_STORE];
  const storeUrl = storeCfg.url || (storeCfg.urlKey ? config[storeCfg.urlKey] : null);

  const interactiveButtons = [];
  if (isValidUrl(storeUrl)) {
    interactiveButtons.push({
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: storeCfg.name || '🔗 Comprar Também / Abrir Loja',
        url: storeUrl,
        merchant_url: storeUrl,
      }),
    });
  } else {
    console.warn('[M8] openStoreUrl inválida/ausente — botão será omitido.');
  }

  try {
    await publishToChannel(sock, config.channelJid, {
      text: body,
      footer: config.storeName,
      interactiveButtons,
    });
    await markPublished(eventKey, config.channelJid);
    return { published: true, eventKey };
  } catch (err) {
    console.error('[M8] Falha ao publicar compra:', err.message);
    await markFailed(eventKey, err.message);
    return { published: false, error: err.message };
  }
}

// ----------------------------------------------------------------------------
// REPROCESSAMENTO DE FALHAS (opcional — chamado periodicamente)
// ----------------------------------------------------------------------------

async function retryFailed(sock, maxAttempts = 3) {
  const db = getPool();
  const res = await db.query(
    `SELECT event_key, event_type, product_id, purchase_id, attempts
     FROM m8_published
     WHERE status = 'failed' AND attempts < $1
     ORDER BY updated_at ASC
     LIMIT 20`,
    [maxAttempts]
  );
  const results = [];
  for (const row of res.rows) {
    try {
      if (row.event_type === 'restock' && row.product_id) {
        const r = await notifyRestock(sock, { productId: row.product_id });
        results.push({ eventKey: row.event_key, ...r });
      } else if (row.event_type === 'purchase' && row.purchase_id) {
        const r = await notifyPurchase(sock, { purchaseId: row.purchase_id });
        results.push({ eventKey: row.event_key, ...r });
      }
    } catch (err) {
      console.error(`[M8] Retry falhou para ${row.event_key}:`, err.message);
      results.push({ eventKey: row.event_key, error: err.message });
    }
  }
  return results;
}

// ----------------------------------------------------------------------------
// ENTRADA PÚBLICA (mensagens não são tratadas aqui — apenas eventos)
// ----------------------------------------------------------------------------

let _initialized = false;

async function init() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
  console.log('[M8] Módulo 8 inicializado.');
}

async function onMessage() {
  // Módulo 8 não processa mensagens recebidas.
  return false;
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  M8_IDS,
  M8_DEFAULT_CONFIG,
  bindM1,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  notifyRestock,
  notifyPurchase,
  retryFailed,
  maskName,
  applyPrivacy,
  formatBRL,
  formatDateBR,
};

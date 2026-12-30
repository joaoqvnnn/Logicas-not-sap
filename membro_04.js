'use strict';

// ============================================================================
// MÓDULO 3 — PAINEL MEMBER — ASSINATURAS PREMIUM / COMPRAS / CREDENCIAIS
// Dependências: pg, crypto (nativo), nodemailer (para envio de e-mail)
// Variáveis de ambiente:
//   DATABASE_URL, DATABASE_SSL
//   M3_ENCRYPTION_KEY   (32 bytes hex/base64 para AES-256-GCM)
//   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM
// Integração: Módulo 1 (bindM1), Módulo 2 (bindM2 opcional),
//   Módulo 7 (delivery callback via setDeliveryCallback)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
let nodemailer = null;
try { nodemailer = require('nodemailer'); }
catch (e) { console.warn('[M3] nodemailer não instalado. Execute: npm install nodemailer'); }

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
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m3_products_active ON m3_products(active, visible, sort_order);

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
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_m3_purchases_attempt
      ON m3_purchases(attempt_id) WHERE attempt_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_jid ON m3_purchases(jid);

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
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M3_IDS = {
  MSG_SERVICES_ENTRY: 'm3_msg_services_entry',
  MSG_CATALOG: 'm3_msg_catalog',
  MSG_PRODUCT_DETAILS: 'm3_msg_product_details',
  MSG_PURCHASE_CONFIRM: 'm3_msg_purchase_confirm',
  MSG_PURCHASE_CANCELLED: 'm3_msg_purchase_cancelled',
  MSG_INSUFFICIENT_BALANCE: 'm3_msg_insufficient_balance',
  MSG_OUT_OF_STOCK: 'm3_msg_out_of_stock',
  MSG_PURCHASE_SUCCESS: 'm3_msg_purchase_success',
  MSG_NO_PRODUCTS: 'm3_msg_no_products',
  MSG_CREDENTIALS_CODE_PROMPT: 'm3_msg_credentials_code_prompt',
  MSG_CODE_WRONG_2: 'm3_msg_code_wrong_2',
  MSG_CODE_WRONG_1: 'm3_msg_code_wrong_1',
  MSG_CODE_WRONG_0: 'm3_msg_code_wrong_0',
  MSG_CODE_EXPIRED: 'm3_msg_code_expired',
  MSG_CODE_SUCCESS: 'm3_msg_code_success',

  BTN_VIEW_SERVICES: 'm3_btn_view_services',
  BTN_BUY: 'm3_btn_buy_',
  BTN_CONFIRM_PURCHASE: 'm3_btn_confirm_',
  BTN_CANCEL_PURCHASE: 'm3_btn_cancel_',
  BTN_ADD_BALANCE: 'm3_btn_add_balance',
  BTN_BACK_MENU: 'm3_btn_back_menu',
  BTN_NEXT_PAGE: 'm3_btn_next_page_',
  BTN_PREV_PAGE: 'm3_btn_prev_page_',
  BTN_VIEW_CREDENTIALS: 'm3_btn_view_credentials',
  BTN_ACTIVATE: 'm3_btn_activate_',
  BTN_VALIDATE_CODE: 'm3_btn_validate_code',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M3_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  productsPerPage: 7,
  codeExpirationMinutes: 15,
  maxCodeAttempts: 3,
  flowServicesId: null,
  flowCredentialsNewId: null,
  flowCredentialsExistingId: null,
  flowCodeValidationId: null,
  messages: {
    [M3_IDS.MSG_SERVICES_ENTRY]: {
      title: '📁 Ver Serviços',
      body:
        '👇 Clique em Ver Serviços e confira nossas assinaturas premium! 📺 🎧\n\n' +
        '💎 Qualidade, variedade e preços especiais em um só lugar!\n\n{NOME_DA_LOJA}',
    },
    [M3_IDS.MSG_CATALOG]: {
      title: '📁 VER SERVIÇOS',
      body: '📁 Assinaturas Premium\n\nToque para selecionar um item.',
      buttonText: '📁 Ver Serviços',
      nextPageTitle: '➡️ Próxima Página',
      nextPageDesc: 'Ver mais serviços',
      prevPageTitle: '⬅️ Página Anterior',
      prevPageDesc: 'Voltar',
      menuTitle: '🏠 Menu Principal',
      menuDesc: 'Voltar ao início',
    },
    [M3_IDS.MSG_PRODUCT_DETAILS]: {
      body:
        '🛍️ SERVIÇO: {NOME_SERVICO}\n\n' +
        '💸 VALOR: {VALOR}\n' +
        '💰 SEU SALDO: {SALDO_ATUAL}\n' +
        '📦 ESTOQUE: {ESTOQUE}',
    },
    [M3_IDS.MSG_PURCHASE_CONFIRM]: {
      body:
        '🛍️ CONFIRMAÇÃO DO PEDIDO\n\n' +
        '📦 Produto: {NOME_SERVICO}\n' +
        '💰 Valor: {VALOR}\n' +
        '👛 Seu saldo: {SALDO_ATUAL}\n\n' +
        '━━━━━━━━━━━━━━━━━━\n\n' +
        'Deseja confirmar a compra?\n\n' +
        'Ao confirmar, o valor será descontado automaticamente da sua carteira.',
    },
    [M3_IDS.MSG_PURCHASE_CANCELLED]: {
      body: '❌ Compra cancelada com sucesso.\n\nNenhuma compra foi creditada e o saldo não foi descontado.',
    },
    [M3_IDS.MSG_INSUFFICIENT_BALANCE]: {
      body:
        '⚠️ Saldo insuficiente!\n\n' +
        'Você não tem saldo suficiente para realizar esta compra.\n\n' +
        'Adicione saldo e tente novamente.',
    },
    [M3_IDS.MSG_OUT_OF_STOCK]: {
      body: '❌ Produto esgotado no momento.\n\nTente novamente mais tarde.',
    },
    [M3_IDS.MSG_PURCHASE_SUCCESS]: {
      body:
        '🎉 COMPRA REALIZADA COM SUCESSO!\n\n' +
        '📦 Produto: {NOME_SERVICO}\n' +
        '💰 Valor pago: {VALOR}\n' +
        '👛 Saldo restante: {SALDO_RESTANTE}\n\n' +
        '━━━━━━━━━━━━━━━━━━\n\n' +
        '✅ Seu produto está sendo processado para entrega.\n\n' +
        'Obrigado por comprar na {NOME_DA_LOJA}! 🐶',
    },
    [M3_IDS.MSG_NO_PRODUCTS]: {
      body: '📁 Nenhum produto disponível no momento.',
    },
    [M3_IDS.MSG_CREDENTIALS_CODE_PROMPT]: {
      body: '🔐 Digite o código que enviei por e-mail para confirmar sua identidade.',
    },
    [M3_IDS.MSG_CODE_WRONG_2]: {
      body: '❌ Código incorreto. Você ainda tem 2 tentativas.',
    },
    [M3_IDS.MSG_CODE_WRONG_1]: {
      body: '❌ Código incorreto. Você ainda tem 1 tentativa.',
    },
    [M3_IDS.MSG_CODE_WRONG_0]: {
      body: '❌ Código incorreto. Tente novamente.',
    },
    [M3_IDS.MSG_CODE_EXPIRED]: {
      body: '❌ Código expirado. Vamos recomeçar quando quiser. 🔁',
    },
    [M3_IDS.MSG_CODE_SUCCESS]: {
      body:
        '✅ Código validado com sucesso!\n\n' +
        '📧 Suas credenciais foram enviadas para o e-mail:\n\n' +
        '{EMAIL_DO_USUARIO}\n\n' +
        '📬 Caso não encontre a mensagem, verifique a caixa de Spam ou Lixo Eletrônico.',
    },
  },
  buttons: {
    [M3_IDS.BTN_VIEW_SERVICES]: { name: '📁 Ver Serviços', type: 'flow', action: 'open_catalog', active: true },
    [M3_IDS.BTN_BUY]: { name: '🛒 Comprar', type: 'quick_reply', active: true },
    [M3_IDS.BTN_CONFIRM_PURCHASE]: { name: '✅ Confirmar Compra', type: 'quick_reply', active: true },
    [M3_IDS.BTN_CANCEL_PURCHASE]: { name: '❌ Cancelar', type: 'quick_reply', active: true },
    [M3_IDS.BTN_ADD_BALANCE]: { name: '💸 Adicionar Saldo', type: 'quick_reply', active: true },
    [M3_IDS.BTN_BACK_MENU]: { name: '🏠 Menu Principal', type: 'quick_reply', active: true },
    [M3_IDS.BTN_ACTIVATE]: { name: '🔗 Ativar Produto', type: 'cta_url', active: true },
    [M3_IDS.BTN_VIEW_CREDENTIALS]: { name: '🔑 Ver Credenciais', type: 'flow', active: true },
    [M3_IDS.BTN_VALIDATE_CODE]: { name: 'Validar Código', type: 'flow', active: true },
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
      `SELECT key, value FROM m3_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M3] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M3_DEFAULT_CONFIG));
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
// INTEGRAÇÃO COM MÓDULOS
// ----------------------------------------------------------------------------

let _m1 = null;
let _m2 = null;
let _deliveryCallback = null;

function bindM1(m1Module) { _m1 = m1Module; }
function bindM2(m2Module) { _m2 = m2Module; }
function setDeliveryCallback(cb) { _deliveryCallback = cb; }

function m1() {
  if (!_m1) throw new Error('[M3] Módulo 1 não vinculado.');
  return _m1;
}

const normalizeJid = (jid) => m1().normalizeJid(jid);
const bareNumber = (jid) => m1().bareNumber(jid);
const getUser = (jid) => m1().getUser(jid);
const getState = (jid) => m1().getState(jid);
const setState = (jid, module, state, data) => m1().setState(jid, module, state, data);
const safeSend = (sock, jid, payload) => m1().safeSend(sock, jid, payload);
const renderTemplate = (tpl, vars) => m1().renderTemplate(tpl, vars);

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

function formatBRL(value) {
  return `R$ ${Number(value || 0).toFixed(2).replace('.', ',')}`;
}

function generatePurchaseId() {
  return `m3_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateAttemptId() {
  return `att_${crypto.randomBytes(6).toString('hex')}`;
}

function generateCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// ----------------------------------------------------------------------------
// CRIPTOGRAFIA DE SENHA
// ----------------------------------------------------------------------------

function getEncryptionKey() {
  const raw = process.env.M3_ENCRYPTION_KEY;
  if (!raw) throw new Error('[M3] M3_ENCRYPTION_KEY não configurada.');
  if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch { /* ignore */ }
  const h = crypto.createHash('sha256').update(raw).digest();
  return h;
}

function encryptPassword(plain) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptPassword(encoded) {
  const key = getEncryptionKey();
  const data = Buffer.from(encoded, 'base64');
  const iv = data.slice(0, 12);
  const tag = data.slice(12, 28);
  const enc = data.slice(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// ----------------------------------------------------------------------------
// E-MAIL
// ----------------------------------------------------------------------------

let _transporter = null;
function getTransporter() {
  if (_transporter) return _transporter;
  if (!nodemailer) throw new Error('nodemailer não instalado');
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = process.env.SMTP_SECURE === 'true';
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) throw new Error('SMTP não configurado');
  _transporter = nodemailer.createTransport({
    host, port, secure,
    auth: { user, pass },
  });
  return _transporter;
}

async function sendEmail({ to, subject, text }) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@example.com';
  const t = getTransporter();
  await t.sendMail({ from, to, subject, text });
}

// ----------------------------------------------------------------------------
// PRODUTOS
// ----------------------------------------------------------------------------

async function listProductsPage(offset, limit) {
  const db = getPool();
  const res = await db.query(
    `SELECT * FROM m3_products
     WHERE active = TRUE AND visible = TRUE AND stock > 0
     ORDER BY sort_order ASC, name ASC
     LIMIT $1 OFFSET $2`,
    [limit + 1, offset]
  );
  const rows = res.rows;
  const hasNext = rows.length > limit;
  return { items: rows.slice(0, limit), hasNext };
}

async function getProductById(productId) {
  const db = getPool();
  const res = await db.query(
    'SELECT * FROM m3_products WHERE id = $1 AND active = TRUE',
    [productId]
  );
  return res.rows[0] || null;
}

// ----------------------------------------------------------------------------
// CREDENCIAIS E CÓDIGOS
// ----------------------------------------------------------------------------

async function getUserCredential(jid) {
  const db = getPool();
  const res = await db.query('SELECT * FROM m3_credentials WHERE jid = $1', [normalizeJid(jid)]);
  return res.rows[0] || null;
}

async function saveUserCredential(jid, email, plainPassword) {
  const db = getPool();
  const enc = encryptPassword(plainPassword);
  await db.query(
    `INSERT INTO m3_credentials (jid, email, password_enc, verified, created_at, updated_at)
     VALUES ($1, $2, $3, TRUE, NOW(), NOW())
     ON CONFLICT (jid) DO UPDATE SET email = $2, password_enc = $3, verified = TRUE, updated_at = NOW()`,
    [normalizeJid(jid), email, enc]
  );
}

async function getPendingPurchaseForCredentials(jid) {
  const db = getPool();
  const res = await db.query(
    `SELECT * FROM m3_purchases
     WHERE jid = $1 AND credentials_delivered = FALSE
     ORDER BY created_at DESC LIMIT 1`,
    [normalizeJid(jid)]
  );
  return res.rows[0] || null;
}

async function createOrReplaceCode(jid, purchaseId, config) {
  const db = getPool();
  const code = generateCode();
  const expiresAt = new Date(Date.now() + (config.codeExpirationMinutes || 15) * 60 * 1000);
  await db.query(
    `INSERT INTO m3_codes (jid, code, attempts, expires_at, purchase_id, created_at)
     VALUES ($1, $2, 0, $3, $4, NOW())
     ON CONFLICT (jid) DO UPDATE SET code = $2, attempts = 0, expires_at = $3, purchase_id = $4, created_at = NOW()`,
    [normalizeJid(jid), code, expiresAt, purchaseId || null]
  );
  return { code, expiresAt };
}

async function getCodeRecord(jid) {
  const db = getPool();
  const res = await db.query('SELECT * FROM m3_codes WHERE jid = $1', [normalizeJid(jid)]);
  return res.rows[0] || null;
}

async function deleteCode(jid) {
  const db = getPool();
  await db.query('DELETE FROM m3_codes WHERE jid = $1', [normalizeJid(jid)]);
}

async function incrementCodeAttempts(jid) {
  const db = getPool();
  const res = await db.query(
    'UPDATE m3_codes SET attempts = attempts + 1 WHERE jid = $1 RETURNING attempts',
    [normalizeJid(jid)]
  );
  return res.rows[0]?.attempts || 0;
}

// ----------------------------------------------------------------------------
// ENVIO DE MENSAGENS
// ----------------------------------------------------------------------------

async function sendServicesEntry(sock, jid) {
  const config = await loadConfig();
  const msg = config.messages[M3_IDS.MSG_SERVICES_ENTRY];
  const body = renderTemplate(`${msg.title}\n\n${msg.body}`, { NOME_DA_LOJA: config.storeName });

  let button;
  if (config.flowServicesId) {
    button = {
      name: 'flow',
      buttonParamsJson: JSON.stringify({
        display_text: config.buttons[M3_IDS.BTN_VIEW_SERVICES].name,
        flow_id: config.flowServicesId,
        flow_cta: 'Abrir',
        flow_action: 'navigate',
        mode: 'published',
      }),
    };
  } else {
    button = {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: config.buttons[M3_IDS.BTN_VIEW_SERVICES].name,
        id: M3_IDS.BTN_VIEW_SERVICES,
      }),
    };
  }

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [button],
  });
  await setState(jid, 'm3', 'services_entry');
}

async function sendCatalog(sock, jid, page) {
  const config = await loadConfig();
  const perPage = config.productsPerPage;
  const offset = page * perPage;
  const { items, hasNext } = await listProductsPage(offset, perPage);
  const catalogMsg = config.messages[M3_IDS.MSG_CATALOG];

  if (items.length === 0 && page === 0) {
    await safeSend(sock, jid, {
      text: config.messages[M3_IDS.MSG_NO_PRODUCTS].body,
      footer: config.storeName,
    });
    return;
  }

  const productRows = items.map((p) => ({
    title: `📦 ${p.name}`,
    description: `💰 ${formatBRL(p.price)} | Estoque: ${p.stock}`,
    rowId: `${M3_IDS.BTN_BUY}${p.id}`,
  }));

  const navRows = [];
  if (hasNext) {
    navRows.push({
      title: catalogMsg.nextPageTitle,
      description: catalogMsg.nextPageDesc,
      rowId: `${M3_IDS.BTN_NEXT_PAGE}${page + 1}`,
    });
  }
  if (page > 0) {
    navRows.push({
      title: catalogMsg.prevPageTitle,
      description: catalogMsg.prevPageDesc,
      rowId: `${M3_IDS.BTN_PREV_PAGE}${page - 1}`,
    });
  }
  navRows.push({
    title: catalogMsg.menuTitle,
    description: catalogMsg.menuDesc,
    rowId: M3_IDS.BTN_BACK_MENU,
  });

  const sections = [{ title: '📁 Assinaturas Premium', rows: productRows }];
  if (navRows.length > 0) sections.push({ title: 'Navegação', rows: navRows });

  await safeSend(sock, jid, {
    text: `${catalogMsg.title}\n\n${catalogMsg.body}`,
    footer: config.storeName,
    listMessage: {
      title: catalogMsg.title,
      description: catalogMsg.body,
      buttonText: catalogMsg.buttonText,
      footerText: config.storeName,
      sections,
    },
  });
  await setState(jid, 'm3', 'catalog', { page });
}

async function sendProductDetails(sock, jid, productId) {
  const config = await loadConfig();
  const product = await getProductById(productId);
  if (!product) {
    await safeSend(sock, jid, { text: '❌ Produto não encontrado.', footer: config.storeName });
    return;
  }
  const user = await getUser(jid);
  const msg = config.messages[M3_IDS.MSG_PRODUCT_DETAILS];
  const body = renderTemplate(msg.body, {
    NOME_SERVICO: product.name,
    VALOR: formatBRL(product.price),
    SALDO_ATUAL: formatBRL(user.balance),
    ESTOQUE: product.stock,
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_BUY].name,
          id: `${M3_IDS.BTN_BUY}${product.id}`,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_ADD_BALANCE].name,
          id: M3_IDS.BTN_ADD_BALANCE,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_BACK_MENU].name,
          id: M3_IDS.BTN_BACK_MENU,
        }),
      },
    ],
  });
  await setState(jid, 'm3', 'product_details', { productId });
}

async function sendPurchaseConfirmation(sock, jid, productId) {
  const config = await loadConfig();
  const product = await getProductById(productId);
  if (!product) {
    await safeSend(sock, jid, { text: '❌ Produto não encontrado.', footer: config.storeName });
    return;
  }
  const user = await getUser(jid);
  const msg = config.messages[M3_IDS.MSG_PURCHASE_CONFIRM];
  const body = renderTemplate(msg.body, {
    NOME_SERVICO: product.name,
    VALOR: formatBRL(product.price),
    SALDO_ATUAL: formatBRL(user.balance),
  });
  const attemptId = generateAttemptId();

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_CONFIRM_PURCHASE].name,
          id: `${M3_IDS.BTN_CONFIRM_PURCHASE}${product.id}_${attemptId}`,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_CANCEL_PURCHASE].name,
          id: `${M3_IDS.BTN_CANCEL_PURCHASE}${product.id}_${attemptId}`,
        }),
      },
    ],
  });
  await setState(jid, 'm3', 'awaiting_confirmation', { productId, attemptId });
}

async function sendInsufficientBalance(sock, jid) {
  const config = await loadConfig();
  await safeSend(sock, jid, {
    text: config.messages[M3_IDS.MSG_INSUFFICIENT_BALANCE].body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_ADD_BALANCE].name,
          id: M3_IDS.BTN_ADD_BALANCE,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_BACK_MENU].name,
          id: M3_IDS.BTN_BACK_MENU,
        }),
      },
    ],
  });
}

async function sendOutOfStock(sock, jid) {
  const config = await loadConfig();
  await safeSend(sock, jid, {
    text: config.messages[M3_IDS.MSG_OUT_OF_STOCK].body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M3_IDS.BTN_BACK_MENU].name,
          id: M3_IDS.BTN_BACK_MENU,
        }),
      },
    ],
  });
}

async function sendPurchaseCancelled(sock, jid) {
  const config = await loadConfig();
  await safeSend(sock, jid, {
    text: config.messages[M3_IDS.MSG_PURCHASE_CANCELLED].body,
    footer: config.storeName,
  });
}

async function sendPurchaseSuccess(sock, jid, purchaseId, product, newBalance) {
  const config = await loadConfig();
  const msg = config.messages[M3_IDS.MSG_PURCHASE_SUCCESS];
  const body = renderTemplate(msg.body, {
    NOME_SERVICO: product.name,
    VALOR: formatBRL(product.price),
    SALDO_RESTANTE: formatBRL(newBalance),
    NOME_DA_LOJA: config.storeName,
  });

  const buttons = [];
  if (product.activation_url) {
    buttons.push({
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: config.buttons[M3_IDS.BTN_ACTIVATE].name,
        url: product.activation_url,
        merchant_url: product.activation_url,
      }),
    });
  }
  buttons.push({
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: config.buttons[M3_IDS.BTN_VIEW_CREDENTIALS].name,
      id: M3_IDS.BTN_VIEW_CREDENTIALS,
    }),
  });
  buttons.push({
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: config.buttons[M3_IDS.BTN_BACK_MENU].name,
      id: M3_IDS.BTN_BACK_MENU,
    }),
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: buttons,
  });
}

async function sendMainMenu(sock, jid) {
  const m1Mod = m1();
  const config = await m1Mod.loadConfig();
  const m1Ids = m1Mod.M1_IDS;
  const msg = config.messages[m1Ids.MSG_MAIN_MENU];
  const buttons = m1Mod.buildButtons(config, 'main_menu');

  if (buttons.length > 3) {
    const entries = Object.entries(config.buttons)
      .filter(([, b]) => b && b.active !== false && Array.isArray(b.visibleIn) && b.visibleIn.includes('main_menu'))
      .sort(([, a], [, b]) => (a.position || 0) - (b.position || 0));
    const rows = entries.slice(0, 10).map(([id, b]) => ({
      title: b.name,
      rowId: id,
      description: '',
    }));
    await m1Mod.safeSend(sock, jid, {
      text: `${msg.title}\n\n${msg.body}`,
      footer: config.storeName,
      listMessage: {
        title: msg.title,
        description: msg.body,
        buttonText: '📋 Ver Menu',
        footerText: config.storeName,
        sections: [{ title: 'Opções', rows }],
      },
    });
  } else {
    await m1Mod.safeSend(sock, jid, {
      text: `${msg.title}\n\n${msg.body}`,
      footer: config.storeName,
      interactiveButtons: buttons,
    });
  }
  await m1Mod.setState(jid, 'm1', 'main_menu');
}

async function sendPixMenu(sock, jid) {
  if (_m2 && typeof _m2.openPixMenu === 'function') {
    await _m2.openPixMenu(sock, jid);
    return;
  }
  try {
    const m2 = require('./membro_02');
    if (typeof m2.openPixMenu === 'function') {
      await m2.openPixMenu(sock, jid);
      return;
    }
  } catch (e) {
    console.warn('[M3] Módulo 2 não disponível:', e.message);
  }
  await safeSend(sock, jid, { text: '⚠️ Sistema de recarga indisponível.' });
}

// ----------------------------------------------------------------------------
// FLUXO DE COMPRA
// ----------------------------------------------------------------------------

async function handleBuyClicked(sock, jid, productId) {
  const config = await loadConfig();
  const product = await getProductById(productId);
  if (!product) {
    await safeSend(sock, jid, { text: '❌ Produto não encontrado.', footer: config.storeName });
    return;
  }
  if (product.stock <= 0) { await sendOutOfStock(sock, jid); return; }
  const user = await getUser(jid);
  if (Number(user.balance) < Number(product.price)) {
    await sendInsufficientBalance(sock, jid);
    return;
  }
  await sendPurchaseConfirmation(sock, jid, productId);
}

async function handleConfirmClicked(sock, jid, productId, attemptId) {
  const config = await loadConfig();
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const userRes = await client.query('SELECT * FROM users WHERE jid = $1 FOR UPDATE', [jid]);
    if (userRes.rows.length === 0) { await client.query('ROLLBACK'); return; }
    const user = userRes.rows[0];

    const existing = await client.query('SELECT * FROM m3_purchases WHERE attempt_id = $1', [attemptId]);
    if (existing.rows.length > 0) { await client.query('ROLLBACK'); return; }

    const prodRes = await client.query(
      'SELECT * FROM m3_products WHERE id = $1 AND active = TRUE FOR UPDATE',
      [productId]
    );
    if (prodRes.rows.length === 0) {
      await client.query('ROLLBACK');
      await safeSend(sock, jid, { text: '❌ Produto não disponível.', footer: config.storeName });
      return;
    }
    const product = prodRes.rows[0];

    if (product.stock <= 0) {
      await client.query('ROLLBACK');
      await sendOutOfStock(sock, jid);
      return;
    }
    if (Number(user.balance) < Number(product.price)) {
      await client.query('ROLLBACK');
      await sendInsufficientBalance(sock, jid);
      return;
    }

    const newBalance = Number(user.balance) - Number(product.price);
    const purchaseId = generatePurchaseId();

    await client.query('UPDATE m3_products SET stock = stock - 1, updated_at = NOW() WHERE id = $1', [productId]);
    await client.query('UPDATE users SET balance = $1, updated_at = NOW() WHERE jid = $2', [newBalance, jid]);
    await client.query(
      `INSERT INTO m3_purchases
        (id, jid, product_id, product_name, price_paid, attempt_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'processing', NOW(), NOW())`,
      [purchaseId, jid, productId, product.name, product.price, attemptId]
    );

    await client.query('COMMIT');

    await sendPurchaseSuccess(sock, jid, purchaseId, product, newBalance);
    await setState(jid, 'm3', 'purchase_success', { purchaseId, productId });

    if (typeof _deliveryCallback === 'function') {
      try { await _deliveryCallback({ purchaseId, jid, productId, product }); }
      catch (err) { console.error('[M3] Erro no callback de entrega:', err.message); }
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[M3] Erro na compra:', err.message);
    await safeSend(sock, jid, { text: '❌ Erro ao processar compra. Tente novamente.' });
  } finally {
    client.release();
  }
}

async function handleCancelClicked(sock, jid) {
  await sendPurchaseCancelled(sock, jid);
  await setState(jid, 'm1', 'main_menu');
}

// ----------------------------------------------------------------------------
// FLUXO DE CREDENCIAIS — ABERTURA
// ----------------------------------------------------------------------------

async function openCredentialsFlow(sock, jid) {
  const config = await loadConfig();
  const cred = await getUserCredential(jid);
  const isRegistered = !!cred;

  const flowId = isRegistered ? config.flowCredentialsExistingId : config.flowCredentialsNewId;
  if (!flowId) {
    await safeSend(sock, jid, {
      text: '⚠️ Central de credenciais indisponível no momento. Configure o Flow no painel.',
      footer: config.storeName,
    });
    return;
  }

  const pending = await getPendingPurchaseForCredentials(jid);
  if (!pending) {
    await safeSend(sock, jid, {
      text: '⚠️ Nenhuma compra pendente de credenciais encontrada.',
      footer: config.storeName,
    });
    return;
  }

  const flowToken = `cred_${pending.id}_${Date.now()}`;
  await setState(jid, 'm3', 'credentials_flow_open', {
    purchaseId: pending.id,
    flowToken,
    registered: isRegistered,
  });

  const screen = isRegistered ? 'CREDENTIALS_EXISTING' : 'CREDENTIALS_NEW';
  const payload = {
    screen,
    data: {
      flow_token: flowToken,
      purchase_id: pending.id,
    },
  };

  // Enviar botão de Flow para o usuário abrir manualmente se necessário
  await safeSend(sock, jid, {
    text: '🔑 Preencha suas informações no formulário abaixo para continuar.',
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'flow',
        buttonParamsJson: JSON.stringify({
          display_text: '🔑 Ver Credenciais',
          flow_id: flowId,
          flow_cta: 'Abrir',
          flow_action: 'navigate',
          flow_action_payload: payload,
          mode: 'published',
        }),
      },
    ],
  });
}

// ----------------------------------------------------------------------------
// FLUXO DE CREDENCIAIS — RECEBIMENTO DA RESPOSTA
// ----------------------------------------------------------------------------

function extractFlowResponse(msg) {
  const m = msg?.message;
  if (!m) return null;
  const r = m.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (!r?.paramsJson) return null;
  try {
    const parsed = JSON.parse(r.paramsJson);
    return { raw: parsed, name: r.name || null };
  } catch {
    return null;
  }
}

function getField(parsed, ...keys) {
  if (!parsed) return null;
  if (parsed.data && typeof parsed.data === 'object') {
    for (const k of keys) if (parsed.data[k] !== undefined) return parsed.data[k];
  }
  for (const k of keys) if (parsed[k] !== undefined) return parsed[k];
  return null;
}

async function handleCredentialsFlowResponse(sock, msg, parsed) {
  const jid = normalizeJid(msg.key.remoteJid);
  const state = await getState(jid);
  if (!state || state.module !== 'm3') return;

  const email = getField(parsed, 'email', 'Email', 'EMAIL');
  const password = getField(parsed, 'password', 'Password', 'PASSWORD', 'senha', 'Senha');
  const password2 = getField(parsed, 'password2', 'password_repeat', 'repeat_password', 'confirm_password', 'repetir_senha');

  if (!email || !password) {
    await safeSend(sock, jid, {
      text: '⚠️ Não foi possível processar o formulário. Tente novamente.',
      footer: (await loadConfig()).storeName,
    });
    return;
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
    await safeSend(sock, jid, { text: '⚠️ E-mail inválido.' });
    return;
  }
  if (String(password).length < 4) {
    await safeSend(sock, jid, { text: '⚠️ Senha muito curta (mínimo 4 caracteres).' });
    return;
  }
  if (password2 !== null && String(password2) !== String(password)) {
    await safeSend(sock, jid, { text: '⚠️ As senhas não conferem.' });
    return;
  }

  const config = await loadConfig();
  const purchaseId = state.data?.purchaseId || null;

  try {
    await saveUserCredential(jid, String(email), String(password));
  } catch (err) {
    console.error('[M3] Erro ao salvar credencial:', err.message);
    await safeSend(sock, jid, { text: '❌ Erro ao salvar suas informações. Tente novamente.' });
    return;
  }

  const { code } = await createOrReplaceCode(jid, purchaseId, config);

  try {
    await sendEmail({
      to: String(email),
      subject: `Seu código de verificação - ${config.storeName}`,
      text:
        `Olá!\n\nSeu código de verificação é: ${code}\n\n` +
        `Este código é válido por ${config.codeExpirationMinutes || 15} minutos.\n\n` +
        `Se você não solicitou, ignore esta mensagem.\n\n${config.storeName}`,
    });
  } catch (err) {
    console.error('[M3] Erro ao enviar e-mail:', err.message);
    await safeSend(sock, jid, {
      text: '❌ Não foi possível enviar o código por e-mail. Verifique as configurações SMTP ou tente novamente.',
    });
    return;
  }

  await safeSend(sock, jid, {
    text: config.messages[M3_IDS.MSG_CREDENTIALS_CODE_PROMPT].body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: '🔐 Validar Código',
          id: M3_IDS.BTN_VALIDATE_CODE,
        }),
      },
    ],
  });
  await setState(jid, 'm3', 'awaiting_code_validation', { purchaseId, email: String(email) });
}

// ----------------------------------------------------------------------------
// VALIDAÇÃO DO CÓDIGO
// ----------------------------------------------------------------------------

async function openCodeValidationFlow(sock, jid) {
  const config = await loadConfig();
  const flowId = config.flowCodeValidationId;
  if (!flowId) {
    await safeSend(sock, jid, {
      text: '⚠️ Validação de código indisponível no momento. Configure o Flow no painel.',
      footer: config.storeName,
    });
    return;
  }

  const codeRec = await getCodeRecord(jid);
  if (!codeRec) {
    await safeSend(sock, jid, {
      text: '⚠️ Nenhum código ativo. Solicite um novo código.',
      footer: config.storeName,
    });
    return;
  }
  if (new Date(codeRec.expires_at).getTime() < Date.now()) {
    await deleteCode(jid);
    await safeSend(sock, jid, {
      text: config.messages[M3_IDS.MSG_CODE_EXPIRED].body,
      footer: config.storeName,
    });
    await setState(jid, 'm1', 'main_menu');
    return;
  }

  const flowToken = `code_${bareNumber(jid)}_${Date.now()}`;
  await safeSend(sock, jid, {
    text: '🔐 Informe o código de 6 dígitos.',
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'flow',
        buttonParamsJson: JSON.stringify({
          display_text: 'Validar Código',
          flow_id: flowId,
          flow_cta: 'Abrir',
          flow_action: 'navigate',
          flow_action_payload: {
            screen: 'CODE_VALIDATION',
            data: { flow_token: flowToken },
          },
          mode: 'published',
        }),
      },
    ],
  });
}

async function handleCodeValidationResponse(sock, msg, parsed) {
  const jid = normalizeJid(msg.key.remoteJid);
  const config = await loadConfig();
  const submitted = getField(parsed, 'code', 'Code', 'CODE', 'codigo', 'Codigo');
  if (!submitted) return;

  const codeRec = await getCodeRecord(jid);
  if (!codeRec) {
    await safeSend(sock, jid, {
      text: '⚠️ Nenhum código ativo. Solicite um novo código.',
      footer: config.storeName,
    });
    await setState(jid, 'm1', 'main_menu');
    return;
  }

  // Expirado
  if (new Date(codeRec.expires_at).getTime() < Date.now()) {
    await deleteCode(jid);
    await safeSend(sock, jid, {
      text: config.messages[M3_IDS.MSG_CODE_EXPIRED].body,
      footer: config.storeName,
    });
    await setState(jid, 'm1', 'main_menu');
    return;
  }

  const maxAttempts = config.maxCodeAttempts || 3;
  const submittedStr = String(submitted).trim();

  if (submittedStr === String(codeRec.code)) {
    // Sucesso
    const cred = await getUserCredential(jid);
    if (!cred) {
      await safeSend(sock, jid, { text: '⚠️ Credenciais não encontradas.' });
      await setState(jid, 'm1', 'main_menu');
      return;
    }
    let plainPassword;
    try { plainPassword = decryptPassword(cred.password_enc); }
    catch (err) {
      console.error('[M3] Erro ao decriptar senha:', err.message);
      await safeSend(sock, jid, { text: '❌ Erro ao recuperar credenciais.' });
      return;
    }

    const purchase = codeRec.purchase_id
      ? (await getPool().query('SELECT * FROM m3_purchases WHERE id = $1', [codeRec.purchase_id])).rows[0]
      : null;

    try {
      const subject = `Suas credenciais - ${config.storeName}`;
      const lines = [
        `Olá!`,
        ``,
        `Aqui estão suas credenciais:`,
        ``,
        `E-mail: ${cred.email}`,
        `Senha: ${plainPassword}`,
      ];
      if (purchase) {
        lines.push(``, `Produto: ${purchase.product_name}`, `Valor: ${formatBRL(purchase.price_paid)}`);
      }
      lines.push(``, `Obrigado por comprar na ${config.storeName}!`);
      await sendEmail({ to: cred.email, subject, text: lines.join('\n') });
    } catch (err) {
      console.error('[M3] Erro ao enviar credenciais por e-mail:', err.message);
      await safeSend(sock, jid, {
        text: '❌ Não foi possível enviar as credenciais por e-mail. Tente novamente.',
      });
      return;
    }

    if (purchase) {
      await getPool().query(
        'UPDATE m3_purchases SET credentials_delivered = TRUE, delivered_at = NOW(), updated_at = NOW() WHERE id = $1',
        [purchase.id]
      );
    }

    await deleteCode(jid);
    await safeSend(sock, jid, {
      text: renderTemplate(config.messages[M3_IDS.MSG_CODE_SUCCESS].body, {
        EMAIL_DO_USUARIO: cred.email,
      }),
      footer: config.storeName,
      interactiveButtons: [
        {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: config.buttons[M3_IDS.BTN_BACK_MENU].name,
            id: M3_IDS.BTN_BACK_MENU,
          }),
        },
      ],
    });
    await setState(jid, 'm1', 'main_menu');
    return;
  }

  // Código incorreto
  const attempts = await incrementCodeAttempts(jid);
  const remaining = maxAttempts - attempts;

  if (remaining <= 0) {
    await deleteCode(jid);
    await safeSend(sock, jid, {
      text: config.messages[M3_IDS.MSG_CODE_WRONG_0].body,
      footer: config.storeName,
    });
    await setState(jid, 'm1', 'main_menu');
    return;
  }

  const msgKey = remaining === 2
    ? M3_IDS.MSG_CODE_WRONG_2
    : remaining === 1
      ? M3_IDS.MSG_CODE_WRONG_1
      : M3_IDS.MSG_CODE_WRONG_0;

  await safeSend(sock, jid, {
    text: config.messages[msgKey].body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: '🔐 Validar Código',
          id: M3_IDS.BTN_VALIDATE_CODE,
        }),
      },
    ],
  });
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  if (buttonId === M3_IDS.BTN_VIEW_SERVICES) {
    await sendCatalog(sock, jid, 0);
    return true;
  }
  if (buttonId.startsWith(M3_IDS.BTN_NEXT_PAGE)) {
    const page = parseInt(buttonId.slice(M3_IDS.BTN_NEXT_PAGE.length), 10);
    if (Number.isFinite(page) && page >= 0) await sendCatalog(sock, jid, page);
    return true;
  }
  if (buttonId.startsWith(M3_IDS.BTN_PREV_PAGE)) {
    const page = parseInt(buttonId.slice(M3_IDS.BTN_PREV_PAGE.length), 10);
    if (Number.isFinite(page) && page >= 0) await sendCatalog(sock, jid, page);
    return true;
  }
  if (buttonId === M3_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }
  if (buttonId === M3_IDS.BTN_ADD_BALANCE) {
    await sendPixMenu(sock, jid);
    return true;
  }
  if (buttonId.startsWith(M3_IDS.BTN_BUY)) {
    const productId = buttonId.slice(M3_IDS.BTN_BUY.length);
    const state = await getState(jid).catch(() => ({ module: null, state: null, data: {} }));
    if (state && state.module === 'm3' && state.state === 'catalog') {
      await sendProductDetails(sock, jid, productId);
      return true;
    }
    await handleBuyClicked(sock, jid, productId);
    return true;
  }
  if (buttonId.startsWith(M3_IDS.BTN_CONFIRM_PURCHASE)) {
    const rest = buttonId.slice(M3_IDS.BTN_CONFIRM_PURCHASE.length);
    const idx = rest.lastIndexOf('_');
    if (idx <= 0) return false;
    const productId = rest.slice(0, idx);
    const attemptId = rest.slice(idx + 1);
    await handleConfirmClicked(sock, jid, productId, attemptId);
    return true;
  }
  if (buttonId.startsWith(M3_IDS.BTN_CANCEL_PURCHASE)) {
    await handleCancelClicked(sock, jid);
    return true;
  }
  if (buttonId === M3_IDS.BTN_VIEW_CREDENTIALS) {
    await openCredentialsFlow(sock, jid);
    return true;
  }
  if (buttonId === M3_IDS.BTN_VALIDATE_CODE) {
    await openCodeValidationFlow(sock, jid);
    return true;
  }
  return false;
}

// ----------------------------------------------------------------------------
// EXTRAÇÃO DE ID DE BOTÃO
// ----------------------------------------------------------------------------

function extractButtonId(msg) {
  const m = msg?.message;
  if (!m) return null;
  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return m.listResponseMessage.singleSelectReply.selectedRowId;
  }
  if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const p = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      return p.id || null;
    } catch { return null; }
  }
  return null;
}

// ----------------------------------------------------------------------------
// ENTRADA PÚBLICA
// ----------------------------------------------------------------------------

let _initialized = false;

async function init() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
  console.log('[M3] Módulo 3 inicializado.');
}

async function onMessage(sock, msg) {
  if (!msg?.key?.remoteJid) return false;
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return false;
  if (msg.key.fromMe) return false;

  // 1. Resposta de Flow (nativeFlowResponseMessage)
  const flowResp = extractFlowResponse(msg);
  if (flowResp && flowResp.raw) {
    const state = await getState(jid).catch(() => null);
    if (state && state.module === 'm3') {
      // Detectar pelo conteúdo: se contém código → validação; se contém email/senha → credenciais
      const parsed = flowResp.raw;
      const hasCode = getField(parsed, 'code', 'Code', 'CODE', 'codigo', 'Codigo') !== null;
      const hasEmail = getField(parsed, 'email', 'Email', 'EMAIL') !== null;

      if (hasEmail) {
        await handleCredentialsFlowResponse(sock, msg, parsed);
        return true;
      }
      if (hasCode) {
        await handleCodeValidationResponse(sock, msg, parsed);
        return true;
      }
    }
  }

  // 2. Botões
  const buttonId = extractButtonId(msg);
  if (buttonId) {
    return await handleButton(sock, msg, buttonId);
  }

  // 3. Código digitado como texto (fallback quando o Flow não é usado)
  const state = await getState(jid).catch(() => null);
  if (state && state.module === 'm3' && state.state === 'awaiting_code_validation') {
    const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
    if (/^\d{6}$/.test(text)) {
      await handleCodeValidationResponse(sock, msg, { code: text });
      return true;
    }
  }

  return false;
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  M3_IDS,
  M3_DEFAULT_CONFIG,
  bindM1,
  bindM2,
  setDeliveryCallback,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  sendServicesEntry,
  sendCatalog,
  sendProductDetails,
  sendPurchaseConfirmation,
  sendPurchaseSuccess,
  sendMainMenu,
  listProductsPage,
  getProductById,
  openCredentialsFlow,
  openCodeValidationFlow,
  formatBRL,
};

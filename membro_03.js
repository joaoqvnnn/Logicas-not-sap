'use strict';

// ============================================================================
// MÓDULO 3 — PAINEL MEMBER — ASSINATURAS PREMIUM / COMPRAS
// Dependências: pg, crypto (nativo)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1), Módulo 2 (bindM2 opcional), Módulo 7
//   (callback de entrega via setDeliveryCallback)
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
    CREATE INDEX IF NOT EXISTS idx_m3_purchases_product ON m3_purchases(product_id);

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

  BTN_VIEW_SERVICES: 'm3_btn_view_services',
  BTN_BUY: 'm3_btn_buy_',
  BTN_CONFIRM_PURCHASE: 'm3_btn_confirm_',
  BTN_CANCEL_PURCHASE: 'm3_btn_cancel_',
  BTN_ADD_BALANCE: 'm3_btn_add_balance',
  BTN_BACK_MENU: 'm3_btn_back_menu',
  BTN_NEXT_PAGE: 'm3_btn_next_page_',
  BTN_PREV_PAGE: 'm3_btn_prev_page_',
  BTN_VIEW_CREDENTIALS: 'm3_btn_view_credentials_',
  BTN_ACTIVATE: 'm3_btn_activate_',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M3_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  productsPerPage: 7,
  flowServicesId: null,
  flowCredentialsId: null,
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
  if (!_m1) throw new Error('[M3] Módulo 1 não vinculado. Chame bindM1() no bootstrap.');
  return _m1;
}

const normalizeJid = (jid) => m1().normalizeJid(jid);
const getUser = (jid) => m1().getUser(jid);
const getState = (jid) => m1().getState(jid);
const setState = (jid, module, state, data) => m1().setState(jid, module, state, data);
const safeSend = (sock, jid, payload) => m1().safeSend(sock, jid, payload);
const renderTemplate = (tpl, vars) => m1().renderTemplate(tpl, vars);

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

function formatBRL(value) {
  return `R$ ${Number(value).toFixed(2).replace('.', ',')}`;
}

function generatePurchaseId() {
  return `m3_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateAttemptId() {
  return `att_${crypto.randomBytes(6).toString('hex')}`;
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
// MENSAGENS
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
    // Fallback: quick_reply que abre a lista nativa de catálogo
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
  if (navRows.length > 0) {
    sections.push({ title: 'Navegação', rows: navRows });
  }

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
  const msg = config.messages[M3_IDS.MSG_INSUFFICIENT_BALANCE];
  await safeSend(sock, jid, {
    text: msg.body,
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

  if (config.flowCredentialsId) {
    buttons.push({
      name: 'flow',
      buttonParamsJson: JSON.stringify({
        display_text: config.buttons[M3_IDS.BTN_VIEW_CREDENTIALS].name,
        flow_id: config.flowCredentialsId,
        flow_cta: 'Abrir',
        flow_action: 'navigate',
        flow_action_payload: {
          screen: 'CREDENTIALS',
          data: { purchase_id: purchaseId },
        },
        mode: 'published',
      }),
    });
  } else {
    buttons.push({
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: config.buttons[M3_IDS.BTN_VIEW_CREDENTIALS].name,
        id: `${M3_IDS.BTN_VIEW_CREDENTIALS}${purchaseId}`,
      }),
    });
  }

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

// ----------------------------------------------------------------------------
// MENU PRINCIPAL (render via Módulo 1)
// ----------------------------------------------------------------------------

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
    console.warn('[M3] Módulo 2 não disponível para openPixMenu:', e.message);
  }
  await safeSend(sock, jid, { text: '⚠️ Sistema de recarga indisponível no momento.' });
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
  if (product.stock <= 0) {
    await sendOutOfStock(sock, jid);
    return;
  }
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

    // Serializa por usuário (impede compras simultâneas duplicadas)
    const userRes = await client.query('SELECT * FROM users WHERE jid = $1 FOR UPDATE', [jid]);
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      await safeSend(sock, jid, { text: '❌ Usuário não encontrado.', footer: config.storeName });
      return;
    }
    const user = userRes.rows[0];

    // Idempotência: se attempt_id já foi processado, retorna silenciosamente
    const existing = await client.query(
      'SELECT * FROM m3_purchases WHERE attempt_id = $1',
      [attemptId]
    );
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return;
    }

    // Bloqueia produto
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

    await client.query(
      'UPDATE m3_products SET stock = stock - 1, updated_at = NOW() WHERE id = $1',
      [productId]
    );
    await client.query(
      'UPDATE users SET balance = $1, updated_at = NOW() WHERE jid = $2',
      [newBalance, jid]
    );
    await client.query(
      `INSERT INTO m3_purchases
        (id, jid, product_id, product_name, price_paid, attempt_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'processing', NOW(), NOW())`,
      [purchaseId, jid, productId, product.name, product.price, attemptId]
    );

    await client.query('COMMIT');

    await sendPurchaseSuccess(sock, jid, purchaseId, product, newBalance);
    await setState(jid, 'm1', 'main_menu');

    // Encaminha para módulo de entrega (Módulo 7)
    if (typeof _deliveryCallback === 'function') {
      try {
        await _deliveryCallback({ purchaseId, jid, productId, product });
      } catch (err) {
        console.error('[M3] Erro no callback de entrega:', err.message);
      }
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[M3] Erro na compra:', err.message);
    await safeSend(sock, jid, {
      text: '❌ Erro ao processar compra. Tente novamente.',
      footer: config.storeName,
    });
  } finally {
    client.release();
  }
}

async function handleCancelClicked(sock, jid) {
  await sendPurchaseCancelled(sock, jid);
  await setState(jid, 'm3', 'product_details', { cancelled: true });
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  // Ver Serviços (fallback quick_reply)
  if (buttonId === M3_IDS.BTN_VIEW_SERVICES) {
    await sendCatalog(sock, jid, 0);
    return true;
  }

  // Paginação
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

  // Menu Principal
  if (buttonId === M3_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }

  // Adicionar Saldo (encaminha para Módulo 2)
  if (buttonId === M3_IDS.BTN_ADD_BALANCE) {
    await sendPixMenu(sock, jid);
    return true;
  }

  // Comprar produto (a partir da lista ou dos detalhes)
  if (buttonId.startsWith(M3_IDS.BTN_BUY)) {
    const productId = buttonId.slice(M3_IDS.BTN_BUY.length);
    // Se veio da lista (catálogo), abrir detalhes primeiro
    const state = await getState(jid).catch(() => ({ module: null, state: null, data: {} }));
    if (state && state.module === 'm3' && state.state === 'catalog') {
      await sendProductDetails(sock, jid, productId);
      return true;
    }
    // Se veio dos detalhes, iniciar fluxo de compra
    await handleBuyClicked(sock, jid, productId);
    return true;
  }

  // Confirmar compra
  if (buttonId.startsWith(M3_IDS.BTN_CONFIRM_PURCHASE)) {
    const rest = buttonId.slice(M3_IDS.BTN_CONFIRM_PURCHASE.length);
    const idx = rest.lastIndexOf('_');
    if (idx <= 0) return false;
    const productId = rest.slice(0, idx);
    const attemptId = rest.slice(idx + 1);
    await handleConfirmClicked(sock, jid, productId, attemptId);
    return true;
  }

  // Cancelar compra
  if (buttonId.startsWith(M3_IDS.BTN_CANCEL_PURCHASE)) {
    await handleCancelClicked(sock, jid);
    return true;
  }

  // Ver Credenciais (fallback quick_reply — Módulo 7 trata)
  if (buttonId.startsWith(M3_IDS.BTN_VIEW_CREDENTIALS)) {
    const purchaseId = buttonId.slice(M3_IDS.BTN_VIEW_CREDENTIALS.length);
    try {
      const m7 = require('./membro_07');
      if (typeof m7.openCredentialsFor === 'function') {
        await m7.openCredentialsFor(sock, jid, purchaseId);
        return true;
      }
    } catch (e) {
      console.warn('[M3] Módulo 7 não disponível:', e.message);
    }
    await safeSend(sock, jid, {
      text: '⚠️ Central de credenciais indisponível no momento. Tente novamente em instantes.',
    });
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
      return p.id || p.flow_id || null;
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

  const buttonId = extractButtonId(msg);
  if (buttonId) {
    return await handleButton(sock, msg, buttonId);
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
  formatBRL,
};

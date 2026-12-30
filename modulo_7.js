'use strict';

// ============================================================================
// MÓDULO 7 — PAINEL MEMBER — CENTRAL DE AVISOS DE ESTOQUE
// Dependências: pg, crypto (nativo)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1), Módulo 3 (m3_products, BTN_BUY),
//   Módulo 12 (chamará notifyRestock quando admin atualizar estoque)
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

  try {
    await db.query(`ALTER TABLE m3_products ADD COLUMN IF NOT EXISTS emoji TEXT DEFAULT '📦'`);
  } catch (err) {
    console.warn('[M7] Não foi possível garantir coluna emoji em m3_products:', err.message);
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS m7_preferences (
      jid TEXT NOT NULL,
      product_id TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      activated_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (jid, product_id)
    );
    CREATE INDEX IF NOT EXISTS idx_m7_prefs_product ON m7_preferences(product_id, active);
    CREATE INDEX IF NOT EXISTS idx_m7_prefs_jid ON m7_preferences(jid, active);

    CREATE TABLE IF NOT EXISTS m7_restock_notifications (
      jid TEXT NOT NULL,
      product_id TEXT NOT NULL,
      event_hash TEXT NOT NULL,
      notified_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (jid, product_id, event_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_m7_restock_product ON m7_restock_notifications(product_id);

    CREATE TABLE IF NOT EXISTS m7_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M7_IDS = {
  MSG_CENTRAL_RETURN: 'm7_msg_central_return',
  MSG_PREFS_ACTIVATED: 'm7_msg_prefs_activated',
  MSG_PREFS_DEACTIVATED: 'm7_msg_prefs_deactivated',
  MSG_RESTOCK_NOTIFY: 'm7_msg_restock_notify',

  BTN_EDIT_STOCK: 'm7_btn_edit_stock',
  BTN_OPEN_CENTRAL: 'm7_btn_open_central',
  BTN_BACK_MENU: 'm7_btn_back_menu',
  BTN_BUY_NOW_PREFIX: 'm7_btn_buy_now_',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M7_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  flowStockId: null,
  messages: {
    [M7_IDS.MSG_CENTRAL_RETURN]: {
      body:
        '📦 CENTRAL DE AVISOS\n\n' +
        'Selecione os produtos na lista e depois escolha abaixo se deseja receber ou não receber avisos.\n\n' +
        'Marcados agora: {QTD_MARCADOS}\n' +
        'Ativos salvos: {QTD_ATIVOS}\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M7_IDS.MSG_PREFS_ACTIVATED]: {
      body:
        '✅ Preferências salvas!\n\n' +
        'Ação: Quero receber avisos (Ativado)\n\n' +
        'Produtos com aviso ativo:\n\n' +
        '{LISTA_PRODUTOS}\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M7_IDS.MSG_PREFS_DEACTIVATED]: {
      body:
        '✅ Preferências salvas!\n\n' +
        'Ação: Não quero receber avisos (Desativado)\n\n' +
        'Produtos com aviso ativo:\n\n' +
        '{LISTA_PRODUTOS}\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M7_IDS.MSG_RESTOCK_NOTIFY]: {
      body:
        '🔔 AVISO DE ESTOQUE!\n\n' +
        '📦 O produto {NOME_PRODUTO} voltou ao estoque!\n\n' +
        '📦 Estoque disponível: {ESTOQUE}\n' +
        '💰 Valor: R$ {VALOR}\n\n' +
        '{NOME_DA_LOJA}',
    },
  },
  buttons: {
    [M7_IDS.BTN_EDIT_STOCK]: { name: '📦 Editar Avisos', type: 'flow', active: true },
    [M7_IDS.BTN_OPEN_CENTRAL]: { name: '🔔 Abrir Central de Avisos', type: 'flow', active: true },
    [M7_IDS.BTN_BACK_MENU]: { name: '🏠 Menu Principal', type: 'quick_reply', active: true },
    [M7_IDS.BTN_BUY_NOW_PREFIX]: { name: '🛒 Comprar Agora', type: 'quick_reply', active: true },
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
      `SELECT key, value FROM m7_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M7] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M7_DEFAULT_CONFIG));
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
  if (!_m1) throw new Error('[M7] Módulo 1 não vinculado.');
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

function eventHash(productId, stock, updatedAt) {
  return crypto
    .createHash('md5')
    .update(`${productId}|${stock}|${updatedAt || ''}`)
    .digest('hex');
}

// ----------------------------------------------------------------------------
// PRODUTOS
// ----------------------------------------------------------------------------

async function listProductsForFlow(jid) {
  const db = getPool();
  const prodRes = await db.query(`
    SELECT id, name, stock, price, emoji, sort_order
    FROM m3_products
    WHERE active = TRUE AND visible = TRUE
    ORDER BY sort_order ASC, name ASC
  `);
  const prefRes = await db.query(
    'SELECT product_id, active FROM m7_preferences WHERE jid = $1',
    [normalizeJid(jid)]
  );
  const prefMap = new Map(prefRes.rows.map((r) => [r.product_id, r.active === true]));

  return prodRes.rows.map((p) => ({
    id: p.id,
    name: p.name,
    stock: Number(p.stock || 0),
    price: Number(p.price || 0),
    emoji: p.emoji || '📦',
    active: prefMap.get(p.id) === true,
  }));
}

async function getProduct(productId) {
  const db = getPool();
  const res = await db.query(
    'SELECT id, name, stock, price, emoji, active, visible, updated_at FROM m3_products WHERE id = $1',
    [productId]
  );
  return res.rows[0] || null;
}

async function getProductsByIds(ids) {
  if (!ids || ids.length === 0) return [];
  const db = getPool();
  const res = await db.query(
    'SELECT id, name, stock, price, emoji FROM m3_products WHERE id = ANY($1::text[])',
    [ids]
  );
  return res.rows;
}

// ----------------------------------------------------------------------------
// PREFERÊNCIAS
// ----------------------------------------------------------------------------

async function countActivePrefs(jid) {
  const db = getPool();
  const res = await db.query(
    'SELECT COUNT(*)::int AS c FROM m7_preferences WHERE jid = $1 AND active = TRUE',
    [normalizeJid(jid)]
  );
  return res.rows[0]?.c || 0;
}

async function getActiveProductIds(jid) {
  const db = getPool();
  const res = await db.query(
    'SELECT product_id FROM m7_preferences WHERE jid = $1 AND active = TRUE ORDER BY product_id',
    [normalizeJid(jid)]
  );
  return res.rows.map((r) => r.product_id);
}

async function upsertPreference(jid, productId, active) {
  const db = getPool();
  await db.query(
    `INSERT INTO m7_preferences (jid, product_id, active, activated_at, updated_at)
     VALUES ($1, $2, $3, CASE WHEN $3 THEN NOW() ELSE NULL END, NOW())
     ON CONFLICT (jid, product_id) DO UPDATE
     SET active = EXCLUDED.active,
         activated_at = CASE WHEN EXCLUDED.active THEN COALESCE(m7_preferences.activated_at, NOW()) ELSE NULL END,
         updated_at = NOW()`,
    [normalizeJid(jid), productId, active === true]
  );
}

async function setPreferencesForUser(jid, productIds, action) {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (action === 'activate') {
      for (const pid of productIds) {
        await client.query(
          `INSERT INTO m7_preferences (jid, product_id, active, activated_at, updated_at)
           VALUES ($1, $2, TRUE, NOW(), NOW())
           ON CONFLICT (jid, product_id) DO UPDATE
           SET active = TRUE, activated_at = COALESCE(m7_preferences.activated_at, NOW()), updated_at = NOW()`,
          [normalizeJid(jid), pid]
        );
      }
    } else if (action === 'deactivate') {
      for (const pid of productIds) {
        await client.query(
          `INSERT INTO m7_preferences (jid, product_id, active, activated_at, updated_at)
           VALUES ($1, $2, FALSE, NULL, NOW())
           ON CONFLICT (jid, product_id) DO UPDATE
           SET active = FALSE, activated_at = NULL, updated_at = NOW()`,
          [normalizeJid(jid), pid]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------------------------
// CONSTRUÇÃO DE MENSAGENS
// ----------------------------------------------------------------------------

async function buildFlowButton(jid, displayText, config) {
  if (!config.flowStockId) return null;
  const products = await listProductsForFlow(jid);
  const token = `stock_${bareNumber(jid)}_${Date.now()}`;
  return {
    name: 'flow',
    buttonParamsJson: JSON.stringify({
      display_text: displayText,
      flow_id: config.flowStockId,
      flow_cta: 'Abrir',
      flow_action: 'navigate',
      flow_action_payload: {
        screen: 'SELECT_PRODUCTS',
        data: {
          flow_token: token,
          products,
        },
      },
      mode: 'published',
    }),
  };
}

// ----------------------------------------------------------------------------
// ABERTURA DO FLOW (fallback quando M1 não abre diretamente)
// ----------------------------------------------------------------------------

async function openStockFlowViaMessage(sock, jid) {
  const config = await loadConfig();
  if (!config.flowStockId) {
    await safeSend(sock, jid, {
      text: '⚠️ Central de avisos indisponível no momento. Configure o Flow no painel administrativo.',
      footer: config.storeName,
    });
    return;
  }
  const flowBtn = await buildFlowButton(jid, config.buttons[M7_IDS.BTN_OPEN_CENTRAL].name, config);
  if (!flowBtn) return;

  await safeSend(sock, jid, {
    interactiveButtons: [flowBtn],
  });
  await setState(jid, 'm7', 'central_open', {});
}

// ----------------------------------------------------------------------------
// RETORNO PÓS-INTERAÇÃO
// ----------------------------------------------------------------------------

async function sendCentralReturn(sock, jid, markedNow) {
  const config = await loadConfig();
  const activeCount = await countActivePrefs(jid);

  const body = renderTemplate(config.messages[M7_IDS.MSG_CENTRAL_RETURN].body, {
    QTD_MARCADOS: markedNow,
    QTD_ATIVOS: activeCount,
    NOME_DA_LOJA: config.storeName,
  });

  const flowBtn = await buildFlowButton(jid, config.buttons[M7_IDS.BTN_OPEN_CENTRAL].name, config);
  const buttons = [];
  if (flowBtn) buttons.push(flowBtn);

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: buttons.length > 0 ? buttons : undefined,
  });
  await setState(jid, 'm7', 'central_return', {});
}

async function sendActivatedMsg(sock, jid) {
  const config = await loadConfig();
  const activeIds = await getActiveProductIds(jid);
  const products = await getProductsByIds(activeIds);

  const list = products.length > 0
    ? products.map((p) => `📦 ${p.emoji || '📦'} ${p.name}`).join('\n')
    : '(nenhum)';

  const body = renderTemplate(config.messages[M7_IDS.MSG_PREFS_ACTIVATED].body, {
    LISTA_PRODUTOS: list,
    NOME_DA_LOJA: config.storeName,
  });

  const flowBtn = await buildFlowButton(jid, config.buttons[M7_IDS.BTN_EDIT_STOCK].name, config);
  const buttons = [];
  if (flowBtn) buttons.push(flowBtn);
  buttons.push({
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: config.buttons[M7_IDS.BTN_BACK_MENU].name,
      id: M7_IDS.BTN_BACK_MENU,
    }),
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: buttons,
  });
}

async function sendDeactivatedMsg(sock, jid) {
  const config = await loadConfig();
  const activeIds = await getActiveProductIds(jid);
  const products = await getProductsByIds(activeIds);

  const list = products.length > 0
    ? products.map((p) => `📦 ${p.emoji || '📦'} ${p.name}`).join('\n')
    : '(nenhum)';

  const body = renderTemplate(config.messages[M7_IDS.MSG_PREFS_DEACTIVATED].body, {
    LISTA_PRODUTOS: list,
    NOME_DA_LOJA: config.storeName,
  });

  const flowBtn = await buildFlowButton(jid, config.buttons[M7_IDS.BTN_EDIT_STOCK].name, config);
  const buttons = [];
  if (flowBtn) buttons.push(flowBtn);
  buttons.push({
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: config.buttons[M7_IDS.BTN_BACK_MENU].name,
      id: M7_IDS.BTN_BACK_MENU,
    }),
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: buttons,
  });
}

// ----------------------------------------------------------------------------
// FLOW RESPONSE — PARSING
// ----------------------------------------------------------------------------

function extractFlowResponse(msg) {
  const m = msg?.message;
  if (!m) return null;
  const r = m.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (!r?.paramsJson) return null;
  try {
    return JSON.parse(r.paramsJson);
  } catch {
    return null;
  }
}

function getField(parsed, ...keys) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.data && typeof parsed.data === 'object') {
    for (const k of keys) if (parsed.data[k] !== undefined) return parsed.data[k];
  }
  for (const k of keys) if (parsed[k] !== undefined) return parsed[k];
  return null;
}

function extractProducts(parsed) {
  const raw = getField(
    parsed,
    'products',
    'selected_products',
    'product_ids',
    'items',
    'productIds',
    'selectedProducts'
  );
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((v) => (typeof v === 'string' ? v : v?.id ?? null))
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function extractAction(parsed) {
  const raw = getField(
    parsed,
    'action',
    'notification_action',
    'choice',
    'decision',
    'notify_action'
  );
  if (!raw) return null;
  const s = String(raw).toLowerCase().trim();
  if (s.includes('activ') || s.includes('ativ') || s.includes('sim') || s.includes('yes') || s === 'on' || s === '1') {
    return 'activate';
  }
  if (s.includes('deactiv') || s.includes('desativ') || s.includes('nao') || s.includes('não') || s.includes('no') || s === 'off' || s === '0') {
    return 'deactivate';
  }
  return null;
}

// ----------------------------------------------------------------------------
// FLOW RESPONSE — HANDLER
// ----------------------------------------------------------------------------

async function handleFlowResponse(sock, msg, parsed) {
  const jid = normalizeJid(msg.key.remoteJid);
  const config = await loadConfig();

  const selectedProducts = extractProducts(parsed);
  const action = extractAction(parsed);

  if (!action) {
    await safeSend(sock, jid, {
      text: '⚠️ Não foi possível identificar sua escolha. Abra a Central de Avisos novamente.',
      footer: config.storeName,
    });
    return;
  }

  // Filtrar produtos válidos
  const validProducts = [];
  if (selectedProducts.length > 0) {
    const rows = await getProductsByIds(selectedProducts);
    for (const r of rows) validProducts.push(r.id);
  }

  try {
    await setPreferencesForUser(jid, validProducts, action);
  } catch (err) {
    console.error('[M7] Erro ao salvar preferências:', err.message);
    await safeSend(sock, jid, {
      text: '❌ Erro ao salvar suas preferências. Tente novamente.',
      footer: config.storeName,
    });
    return;
  }

  if (action === 'activate') {
    await sendActivatedMsg(sock, jid);
  } else {
    await sendDeactivatedMsg(sock, jid);
  }

  await sendCentralReturn(sock, jid, selectedProducts.length);
}

// ----------------------------------------------------------------------------
// NOTIFICAÇÃO DE REPOSIÇÃO
// ----------------------------------------------------------------------------

async function notifyRestock(sock, productId) {
  if (!sock) {
    console.warn('[M7] notifyRestock chamado sem sock.');
    return { notified: 0 };
  }
  const db = getPool();
  const config = await loadConfig();

  const product = await getProduct(productId);
  if (!product) {
    console.warn(`[M7] Produto não encontrado: ${productId}`);
    return { notified: 0 };
  }
  if (!product.active || !product.visible) {
    console.log(`[M7] Produto ${productId} não está ativo/visível — notificação ignorada.`);
    return { notified: 0 };
  }
  if (Number(product.stock) <= 0) {
    console.log(`[M7] Produto ${productId} sem estoque — notificação ignorada.`);
    return { notified: 0 };
  }

  const hash = eventHash(product.id, product.stock, product.updated_at);

  const prefsRes = await db.query(
    'SELECT jid FROM m7_preferences WHERE product_id = $1 AND active = TRUE',
    [productId]
  );

  let notified = 0;
  for (const row of prefsRes.rows) {
    const jid = row.jid;
    try {
      const exists = await db.query(
        'SELECT 1 FROM m7_restock_notifications WHERE jid = $1 AND product_id = $2 AND event_hash = $3',
        [jid, productId, hash]
      );
      if (exists.rows.length > 0) continue;

      const user = await getUser(jid).catch(() => null);
      if (!user || !user.access_granted) continue;

      const body = renderTemplate(config.messages[M7_IDS.MSG_RESTOCK_NOTIFY].body, {
        NOME_PRODUTO: product.name,
        ESTOQUE: product.stock,
        VALOR: Number(product.price || 0).toFixed(2).replace('.', ','),
        NOME_DA_LOJA: config.storeName,
      });

      const buyBtnId = `${M7_IDS.BTN_BUY_NOW_PREFIX}${product.id}`;

      await safeSend(sock, jid, {
        text: body,
        footer: config.storeName,
        interactiveButtons: [
          {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
              display_text: config.buttons[M7_IDS.BTN_BUY_NOW_PREFIX].name,
              id: buyBtnId,
            }),
          },
          {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
              display_text: config.buttons[M7_IDS.BTN_BACK_MENU].name,
              id: M7_IDS.BTN_BACK_MENU,
            }),
          },
        ],
      });

      await db.query(
        'INSERT INTO m7_restock_notifications (jid, product_id, event_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [jid, productId, hash]
      );
      notified += 1;
    } catch (err) {
      console.error(`[M7] Falha ao notificar ${jid}:`, err.message);
    }
  }

  return { notified, productId, total: prefsRes.rows.length };
}

// ----------------------------------------------------------------------------
// MENU PRINCIPAL (delegação ao Módulo 1)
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

// ----------------------------------------------------------------------------
// DELEGAÇÃO PARA MÓDULO 3 (COMPRAR AGORA)
// ----------------------------------------------------------------------------

async function delegateBuyToM3(sock, msg, productId) {
  try {
    const m3 = require('./membro_03');
    if (m3 && typeof m3.onMessage === 'function') {
      // Simula o clique no botão BUY do M3
      const fakeMsg = {
        ...msg,
        message: {
          buttonsResponseMessage: {
            selectedButtonId: `m3_btn_buy_${productId}`,
          },
        },
      };
      return await m3.onMessage(sock, fakeMsg);
    }
  } catch (err) {
    console.error('[M7] Erro ao delegar compra para M3:', err.message);
  }
  return false;
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  const m1Mod = m1();
  const m1Ids = m1Mod.M1_IDS;

  // Botão do menu principal (M1) — "📦 Aviso de Estoque"
  if (buttonId === m1Ids.BTN_STOCK_FLOW) {
    await openStockFlowViaMessage(sock, jid);
    return true;
  }

  if (buttonId === M7_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }

  if (buttonId === M7_IDS.BTN_OPEN_CENTRAL || buttonId === M7_IDS.BTN_EDIT_STOCK) {
    await openStockFlowViaMessage(sock, jid);
    return true;
  }

  if (buttonId.startsWith(M7_IDS.BTN_BUY_NOW_PREFIX)) {
    const productId = buttonId.slice(M7_IDS.BTN_BUY_NOW_PREFIX.length);
    await delegateBuyToM3(sock, msg, productId);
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
  console.log('[M7] Módulo 7 inicializado.');
}

async function onMessage(sock, msg) {
  if (!msg?.key?.remoteJid) return false;
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return false;
  if (msg.key.fromMe) return false;

  // 1. Resposta de Flow (nativeFlowResponseMessage)
  const flowParsed = extractFlowResponse(msg);
  if (flowParsed) {
    const hasProducts =
      getField(flowParsed, 'products', 'selected_products', 'product_ids', 'items', 'productIds', 'selectedProducts') !== null;
    const hasAction =
      getField(flowParsed, 'action', 'notification_action', 'choice', 'decision', 'notify_action') !== null;
    if (hasProducts || hasAction) {
      await handleFlowResponse(sock, msg, flowParsed);
      return true;
    }
  }

  // 2. Botões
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
  M7_IDS,
  M7_DEFAULT_CONFIG,
  bindM1,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  openStockFlowViaMessage,
  sendCentralReturn,
  notifyRestock,
  listProductsForFlow,
  countActivePrefs,
  getActiveProductIds,
  setPreferencesForUser,
  upsertPreference,
  sendMainMenu,
};

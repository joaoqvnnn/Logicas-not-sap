'use strict';

// ============================================================================
// MÓDULO 6 — PAINEL MEMBER — SUPORTE
// Dependências: pg (via Módulo 1)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1) — menu principal, estado, safeSend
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
    CREATE TABLE IF NOT EXISTS m6_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M6_IDS = {
  MSG_SUPPORT_CENTER: 'm6_msg_support_center',
  BTN_TALK_SUPPORT: 'm6_btn_talk_support',
  BTN_BACK_MENU: 'm6_btn_back_menu',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M6_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  supportUrl: null,
  messages: {
    [M6_IDS.MSG_SUPPORT_CENTER]: {
      title: '🆘 CENTRAL DE ATENDIMENTO',
      body:
        'Precisa de ajuda? Nossa equipe está disponível para atender você.\n\n' +
        'Clique no botão abaixo para falar diretamente com o suporte.\n\n' +
        '{NOME_DA_LOJA}',
    },
  },
  buttons: {
    [M6_IDS.BTN_TALK_SUPPORT]: {
      name: '💬 Falar com Suporte',
      type: 'cta_url',
      urlKey: 'supportUrl',
      active: true,
    },
    [M6_IDS.BTN_BACK_MENU]: {
      name: '🏠 Menu Principal',
      type: 'quick_reply',
      action: 'back_main_menu',
      active: true,
    },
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
      `SELECT key, value FROM m6_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M6] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M6_DEFAULT_CONFIG));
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
  if (!_m1) throw new Error('[M6] Módulo 1 não vinculado. Chame bindM1(require("./membro_01")).');
  return _m1;
}

const normalizeJid = (jid) => m1().normalizeJid(jid);
const getUser = (jid) => m1().getUser(jid);
const setState = (jid, module, state, data) => m1().setState(jid, module, state, data);
const safeSend = (sock, jid, payload) => m1().safeSend(sock, jid, payload);
const renderTemplate = (tpl, vars) => m1().renderTemplate(tpl, vars);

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
// CENTRAL DE ATENDIMENTO
// ----------------------------------------------------------------------------

function isValidUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

async function openSupportCenter(sock, jid) {
  const config = await loadConfig();

  let user;
  try { user = await getUser(jid); }
  catch (err) {
    console.error('[M6] Erro ao obter usuário:', err.message);
    return;
  }
  if (!user.access_granted) return;

  const msg = config.messages[M6_IDS.MSG_SUPPORT_CENTER];
  const body = renderTemplate(`${msg.title}\n\n${msg.body}`, {
    NOME_DA_LOJA: config.storeName,
  });

  const supportBtnCfg = config.buttons[M6_IDS.BTN_TALK_SUPPORT];
  const supportUrl = supportBtnCfg.url || (supportBtnCfg.urlKey ? config[supportBtnCfg.urlKey] : null) || config.supportUrl;

  const buttons = [];

  if (isValidUrl(supportUrl)) {
    buttons.push({
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: supportBtnCfg.name || '💬 Falar com Suporte',
        url: supportUrl,
        merchant_url: supportUrl,
      }),
    });
  } else {
    console.warn('[M6] supportUrl ausente ou inválida nas configurações. Botão de suporte não será exibido.');
  }

  buttons.push({
    name: 'quick_reply',
    buttonParamsJson: JSON.stringify({
      display_text: config.buttons[M6_IDS.BTN_BACK_MENU].name,
      id: M6_IDS.BTN_BACK_MENU,
    }),
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: buttons,
  });
  await setState(jid, 'm6', 'support_center', {});
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  if (buttonId === M6_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }

  // Qualquer botão de suporte (o clique em cta_url é tratado pelo próprio WhatsApp)
  if (buttonId === M6_IDS.BTN_TALK_SUPPORT) {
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
  console.log('[M6] Módulo 6 inicializado.');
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
  M6_IDS,
  M6_DEFAULT_CONFIG,
  bindM1,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  openSupportCenter,
  sendMainMenu,
  isValidUrl,
};

'use strict';

// ============================================================================
// MÓDULO 1 — PAINEL MEMBER — ACESSO, VERIFICAÇÃO E MENU PRINCIPAL
// Dependências: pg (PostgreSQL) + @whiskeysockets/baileys (>= 6.x)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// ============================================================================

const { Pool } = require('pg');

// ============================================================================
// BANCO DE DADOS
// ============================================================================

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
    CREATE TABLE IF NOT EXISTS users (
      jid TEXT PRIMARY KEY,
      push_name TEXT,
      access_granted BOOLEAN DEFAULT FALSE,
      access_granted_at TIMESTAMPTZ,
      welcome_sent BOOLEAN DEFAULT FALSE,
      balance NUMERIC(12,2) DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_states (
      jid TEXT PRIMARY KEY,
      module TEXT,
      state TEXT,
      data JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS verification_attempts (
      id SERIAL PRIMARY KEY,
      jid TEXT NOT NULL,
      in_channel BOOLEAN,
      in_group BOOLEAN,
      granted BOOLEAN,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS module_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_verification_attempts_jid ON verification_attempts(jid);
  `);
}

// ============================================================================
// IDENTIFICADORES
// ============================================================================

const M1_IDS = {
  MSG_ACCESS_RESTRICTED: 'm1_msg_access_restricted',
  MSG_VERIFY_PENDING: 'm1_msg_verify_pending',
  MSG_VERIFY_TECH_LIMIT: 'm1_msg_verify_tech_limit',
  MSG_WELCOME: 'm1_msg_welcome',
  MSG_MAIN_MENU: 'm1_msg_main_menu',
  BTN_ENTER_CHANNEL: 'm1_btn_enter_channel',
  BTN_ENTER_GROUP: 'm1_btn_enter_group',
  BTN_VERIFY: 'm1_btn_verify',
  BTN_ADD_BALANCE: 'm1_btn_add_balance',
  BTN_PREMIUM: 'm1_btn_premium',
  BTN_ACCOUNT: 'm1_btn_account',
  BTN_AFFILIATES: 'm1_btn_affiliates',
  BTN_SUPPORT: 'm1_btn_support',
  BTN_STOCK_FLOW: 'm1_btn_stock_flow',
};

// ============================================================================
// CONFIGURAÇÃO PADRÃO (editável pelo Painel Admin via module_configs)
// ============================================================================

const M1_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  channelLink: 'https://whatsapp.com/channel/CONFIGURE_NO_PAINEL',
  groupLink: 'https://chat.whatsapp.com/CONFIGURE_NO_PAINEL',
  channelJid: null,
  groupJid: null,
  messages: {
    [M1_IDS.MSG_ACCESS_RESTRICTED]: {
      title: '🔒 ACESSO RESTRITO',
      body:
        'Para utilizar nosso serviço é obrigatório se inscrever no nosso Canal e no nosso Grupo.\n\n' +
        '1️⃣ Entre no Canal\n2️⃣ Entre no Grupo\n\n' +
        '⚡ A liberação é automática assim que você entrar nos dois!',
    },
    [M1_IDS.MSG_VERIFY_PENDING]: {
      title: '⚠️ Verificação pendente',
      body_channel_only_fail:
        '❌ Você ainda não entrou no Grupo.\n\nEntre nos locais indicados acima e toque em Verificar Participação novamente.',
      body_group_only_fail:
        '❌ Você ainda não entrou no Canal.\n\nEntre nos locais indicados acima e toque em Verificar Participação novamente.',
      body_both_fail:
        '❌ Você ainda não entrou no Grupo.\n❌ Você ainda não entrou no Canal.\n\nEntre nos locais indicados acima e toque em Verificar Participação novamente.',
    },
    [M1_IDS.MSG_VERIFY_TECH_LIMIT]: {
      title: '⚠️ Verificação indisponível',
      body:
        'Não foi possível verificar sua participação automaticamente neste momento. ' +
        'Entre em contato com o suporte.',
    },
    [M1_IDS.MSG_WELCOME]: {
      title: '🎉 BEM-VINDO(A) À {NOME_DA_LOJA}!',
      body:
        '🙆 Usuário: {nome_do_zap}\n' +
        '👤 NÚMERO: {numero_do_usuario}\n' +
        '💰 SALDO: R$ {SALDO_ATUAL}\n\n' +
        '━━━━━━━━━━━━━━━━━━━━\n\n' +
        '🚀 STREAMINGS COM PREÇO DE REVENDA!\n\n' +
        'Tenha acesso a contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰\n\n' +
        '⚠️ Reembolso somente em saldo no bot.',
    },
    [M1_IDS.MSG_MAIN_MENU]: {
      title: '📋 MENU PRINCIPAL',
      body: 'Escolha uma opção abaixo:',
    },
  },
  buttons: {
    [M1_IDS.BTN_ENTER_CHANNEL]: {
      name: '📢 Entrar no Canal',
      type: 'link',
      urlKey: 'channelLink',
      active: true,
      position: 1,
      visibleIn: ['access_restricted', 'verify_pending'],
    },
    [M1_IDS.BTN_ENTER_GROUP]: {
      name: '👥 Entrar no Grupo',
      type: 'link',
      urlKey: 'groupLink',
      active: true,
      position: 2,
      visibleIn: ['access_restricted', 'verify_pending'],
    },
    [M1_IDS.BTN_VERIFY]: {
      name: '✅ Verificar Participação',
      type: 'quick_reply',
      action: 'verify_participation',
      active: true,
      position: 3,
      visibleIn: ['access_restricted', 'verify_pending'],
    },
    [M1_IDS.BTN_ADD_BALANCE]: {
      name: '💸 Adicionar Saldo',
      type: 'quick_reply',
      action: 'goto_module',
      target: 'module_02_wallet',
      active: true,
      position: 1,
      visibleIn: ['main_menu'],
    },
    [M1_IDS.BTN_PREMIUM]: {
      name: '📁 Assinaturas Premium',
      type: 'quick_reply',
      action: 'goto_module',
      target: 'module_03_catalog',
      active: true,
      position: 2,
      visibleIn: ['main_menu'],
    },
    [M1_IDS.BTN_ACCOUNT]: {
      name: '📋 Minha Conta',
      type: 'quick_reply',
      action: 'goto_module',
      target: 'module_08_account',
      active: true,
      position: 3,
      visibleIn: ['main_menu'],
    },
    [M1_IDS.BTN_AFFILIATES]: {
      name: '🤝 Área de Associados',
      type: 'quick_reply',
      action: 'goto_module',
      target: 'module_09_affiliates',
      active: true,
      position: 4,
      visibleIn: ['main_menu'],
    },
    [M1_IDS.BTN_SUPPORT]: {
      name: '🆘 Contato de Suporte',
      type: 'quick_reply',
      action: 'goto_module',
      target: 'module_support',
      active: true,
      position: 5,
      visibleIn: ['main_menu'],
    },
    [M1_IDS.BTN_STOCK_FLOW]: {
      name: '📦 Aviso de Estoque',
      type: 'flow',
      action: 'open_flow',
      flowId: null,
      active: true,
      position: 6,
      visibleIn: ['main_menu'],
    },
  },
};

// ============================================================================
// CONFIG LOADER (DB-aware)
// ============================================================================

let _cachedConfig = null;
let _cacheTime = 0;
const CACHE_TTL_MS = 30 * 1000;

function deepMerge(target, source) {
  if (!source || typeof source !== 'object') return target;
  const out = Array.isArray(target) ? [...target] : { ...target };
  for (const k of Object.keys(source)) {
    const v = source[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function loadConfig() {
  const now = Date.now();
  if (_cachedConfig && now - _cacheTime < CACHE_TTL_MS) return _cachedConfig;

  let dbRoot = null;
  let dbMessages = null;
  let dbButtons = null;
  try {
    const db = getPool();
    const res = await db.query(`SELECT key, value FROM module_configs WHERE key IN ('m1_root','m1_messages','m1_buttons')`);
    for (const row of res.rows) {
      if (row.key === 'm1_root') dbRoot = row.value;
      else if (row.key === 'm1_messages') dbMessages = row.value;
      else if (row.key === 'm1_buttons') dbButtons = row.value;
    }
  } catch (err) {
    console.error('[M1] Erro ao carregar config do DB:', err.message);
  }

  let merged = { ...M1_DEFAULT_CONFIG };
  if (dbRoot) merged = deepMerge(merged, dbRoot);
  if (dbMessages) merged.messages = deepMerge(merged.messages, dbMessages);
  if (dbButtons) merged.buttons = deepMerge(merged.buttons, dbButtons);

  _cachedConfig = merged;
  _cacheTime = now;
  return merged;
}

function invalidateConfigCache() {
  _cachedConfig = null;
  _cacheTime = 0;
}

// ============================================================================
// JID HELPERS
// ============================================================================

function normalizeJid(jid) {
  if (!jid) return null;
  return String(jid).replace(/:\d+@/, '@');
}

function bareNumber(jid) {
  if (!jid) return null;
  const s = String(jid);
  const m = s.match(/^(\d+)[:\-@]/);
  return m ? m[1] : s.split('@')[0];
}

// ============================================================================
// USER STATE (DB)
// ============================================================================

async function getUser(jid) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  const res = await db.query('SELECT * FROM users WHERE jid = $1', [normalized]);
  if (res.rows.length > 0) return res.rows[0];
  const insert = await db.query(
    `INSERT INTO users (jid, created_at, updated_at) VALUES ($1, NOW(), NOW())
     ON CONFLICT (jid) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [normalized]
  );
  return insert.rows[0];
}

async function updateUserName(jid, pushName) {
  if (!pushName) return;
  const db = getPool();
  const normalized = normalizeJid(jid);
  await db.query(
    'UPDATE users SET push_name = $1, updated_at = NOW() WHERE jid = $2 AND (push_name IS NULL OR push_name <> $1)',
    [String(pushName).substring(0, 100), normalized]
  );
}

async function markWelcomeSent(jid) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  const res = await db.query(
    'UPDATE users SET welcome_sent = TRUE, updated_at = NOW() WHERE jid = $1 AND welcome_sent = FALSE RETURNING jid',
    [normalized]
  );
  return res.rowCount > 0;
}

async function setAccessGranted(jid, granted) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  await db.query(
    `UPDATE users SET access_granted = $1,
       access_granted_at = CASE WHEN $1 THEN NOW() ELSE NULL END,
       updated_at = NOW()
     WHERE jid = $2`,
    [granted, normalized]
  );
}

async function getState(jid) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  const res = await db.query('SELECT * FROM user_states WHERE jid = $1', [normalized]);
  if (res.rows.length === 0) return { jid: normalized, module: null, state: null, data: {} };
  return res.rows[0];
}

async function setState(jid, module, state, data = null) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  if (data === null) {
    await db.query(
      `INSERT INTO user_states (jid, module, state, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (jid) DO UPDATE SET module = $2, state = $3, updated_at = NOW()`,
      [normalized, module, state]
    );
  } else {
    await db.query(
      `INSERT INTO user_states (jid, module, state, data, updated_at) VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (jid) DO UPDATE SET module = $2, state = $3, data = $4::jsonb, updated_at = NOW()`,
      [normalized, module, state, JSON.stringify(data)]
    );
  }
}

async function logVerificationAttempt(jid, inChannel, inGroup, granted) {
  try {
    const db = getPool();
    await db.query(
      'INSERT INTO verification_attempts (jid, in_channel, in_group, granted) VALUES ($1, $2, $3, $4)',
      [normalizeJid(jid), inChannel, inGroup, granted]
    );
  } catch (err) {
    console.error('[M1] Erro ao registrar tentativa de verificação:', err.message);
  }
}

// ============================================================================
// VERIFICAÇÃO DE PARTICIPAÇÃO
// ============================================================================

async function verifyGroupMembership(sock, groupJid, userJid) {
  if (!groupJid) return { status: 'not_configured' };
  try {
    if (typeof sock.groupMetadata !== 'function') {
      return { status: 'unsupported', reason: 'groupMetadata não disponível' };
    }
    const metadata = await sock.groupMetadata(groupJid);
    if (!metadata || !Array.isArray(metadata.participants)) {
      return { status: 'error', error: 'metadata inválido' };
    }
    const userBare = bareNumber(userJid);
    const found = metadata.participants.some(p => bareNumber(p.id) === userBare);
    return { status: 'ok', inGroup: found };
  } catch (err) {
    console.error('[M1] Erro ao verificar grupo:', err.message);
    return { status: 'error', error: err.message };
  }
}

async function verifyChannelMembership(sock, channelJid, userJid) {
  if (!channelJid) return { status: 'not_configured' };
  try {
    if (typeof sock.newsletterMetadata !== 'function') {
      return { status: 'unsupported', reason: 'newsletterMetadata não disponível' };
    }
    const metadata = await sock.newsletterMetadata(channelJid);
    if (!metadata) return { status: 'error', error: 'metadata vazio' };
    // A API do WhatsApp/Baileys não expõe lista de seguidores de canal (newsletter)
    // Se a versão utilizada expor, verificamos; caso contrário, reportamos limitação
    if (Array.isArray(metadata.subscribers)) {
      const userBare = bareNumber(userJid);
      const found = metadata.subscribers.some(s => {
        const sid = typeof s === 'string' ? s : (s.jid || s.id || '');
        return bareNumber(sid) === userBare;
      });
      return { status: 'ok', inChannel: found };
    }
    return { status: 'unsupported', reason: 'API não expõe lista de seguidores do canal' };
  } catch (err) {
    console.error('[M1] Erro ao verificar canal:', err.message);
    return { status: 'error', error: err.message };
  }
}

// ============================================================================
// RENDERIZAÇÃO DE MENSAGENS E BOTÕES
// ============================================================================

function renderTemplate(tpl, vars) {
  if (!tpl) return '';
  return String(tpl).replace(/\{([A-Z0-9_]+)\}/gi, (_, k) => {
    return vars[k] !== undefined ? String(vars[k]) : `{${k}}`;
  });
}

function buildButtons(config, context) {
  const entries = Object.entries(config.buttons)
    .filter(([, b]) => b && b.active !== false && Array.isArray(b.visibleIn) && b.visibleIn.includes(context))
    .sort(([, a], [, b]) => (a.position || 0) - (b.position || 0));

  const result = [];
  for (const [id, b] of entries) {
    if (b.type === 'link') {
      const url = b.url || (b.urlKey ? config[b.urlKey] : null);
      if (!url) continue;
      result.push({
        name: 'cta_url',
        buttonParamsJson: JSON.stringify({
          display_text: b.name,
          url,
          merchant_url: url,
        }),
      });
    } else if (b.type === 'quick_reply') {
      result.push({
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({ display_text: b.name, id }),
      });
    } else if (b.type === 'flow') {
      if (b.flowId) {
        result.push({
          name: 'flow',
          buttonParamsJson: JSON.stringify({
            display_text: b.name,
            flow_id: b.flowId,
            flow_cta: b.name,
            flow_action: 'navigate',
            mode: 'published',
          }),
        });
      } else {
        // flowId ainda não configurado pelo admin — renderiza como quick_reply
        result.push({
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({ display_text: b.name, id }),
        });
      }
    }
  }
  return result;
}

function buildAccessRestrictedMessage(config) {
  const msg = config.messages[M1_IDS.MSG_ACCESS_RESTRICTED];
  return {
    text: `${msg.title}\n\n${msg.body}`,
    footer: config.storeName,
    interactiveButtons: buildButtons(config, 'access_restricted'),
  };
}

function buildVerifyPendingMessage(config, inChannel, inGroup) {
  const msg = config.messages[M1_IDS.MSG_VERIFY_PENDING];
  let body;
  if (!inChannel && !inGroup) body = msg.body_both_fail;
  else if (!inChannel) body = msg.body_group_only_fail;
  else body = msg.body_channel_only_fail;
  return {
    text: `${msg.title}\n\n${body}`,
    footer: config.storeName,
    interactiveButtons: buildButtons(config, 'verify_pending'),
  };
}

function buildVerifyTechLimitMessage(config) {
  const msg = config.messages[M1_IDS.MSG_VERIFY_TECH_LIMIT];
  return {
    text: `${msg.title}\n\n${msg.body}`,
    footer: config.storeName,
    interactiveButtons: buildButtons(config, 'verify_pending'),
  };
}

function buildWelcomeMessage(config, user) {
  const msg = config.messages[M1_IDS.MSG_WELCOME];
  const vars = {
    NOME_DA_LOJA: config.storeName,
    nome_do_zap: user.push_name || 'Usuário',
    numero_do_usuario: bareNumber(user.jid),
    SALDO_ATUAL: Number(user.balance || 0).toFixed(2).replace('.', ','),
  };
  return {
    text: renderTemplate(`${msg.title}\n\n${msg.body}`, vars),
    footer: config.storeName,
  };
}

function buildMainMenuMessage(config) {
  const msg = config.messages[M1_IDS.MSG_MAIN_MENU];
  const entries = Object.entries(config.buttons)
    .filter(([, b]) => b && b.active !== false && Array.isArray(b.visibleIn) && b.visibleIn.includes('main_menu'))
    .sort(([, a], [, b]) => (a.position || 0) - (b.position || 0));

  // Menu com mais de 3 botões → usar lista (WhatsApp limita botões quick_reply a 3)
  if (entries.length > 3) {
    const rows = entries.slice(0, 10).map(([id, b]) => ({
      title: b.name,
      rowId: id,
      description: '',
    }));
    return {
      text: `${msg.title}\n\n${msg.body}`,
      footer: config.storeName,
      listMessage: {
        title: msg.title,
        description: msg.body,
        buttonText: '📋 Ver Menu',
        footerText: config.storeName,
        sections: [{ title: 'Opções', rows }],
      },
    };
  }

  return {
    text: `${msg.title}\n\n${msg.body}`,
    footer: config.storeName,
    interactiveButtons: buildButtons(config, 'main_menu'),
  };
}

// ============================================================================
// ENVIO SEGURO COM FALLBACK
// ============================================================================

async function safeSend(sock, jid, payload) {
  try {
    await sock.sendMessage(jid, payload);
    return true;
  } catch (err) {
    console.error(`[M1] Falha no envio para ${jid}:`, err.message);
    // Fallback 1: listMessage → texto puro
    if (payload.listMessage) {
      try {
        const lm = payload.listMessage;
        const lines = (lm.sections?.[0]?.rows || []).map(r => `• ${r.title}`).join('\n');
        await sock.sendMessage(jid, {
          text: `${payload.text}\n\n${lines}${payload.footer ? `\n\n_${payload.footer}_` : ''}`,
        });
        return true;
      } catch (e2) {
        console.error('[M1] Fallback lista falhou:', e2.message);
      }
    }
    // Fallback 2: interactiveButtons → buttons tradicionais
    if (Array.isArray(payload.interactiveButtons)) {
      try {
        const buttons = payload.interactiveButtons.map(b => {
          let p = {};
          try { p = JSON.parse(b.buttonParamsJson); } catch {}
          return {
            buttonId: p.id || p.url || p.flow_id || Math.random().toString(36).slice(2),
            buttonText: { displayText: p.display_text || 'Ação' },
            type: 1,
          };
        }).slice(0, 3);
        await sock.sendMessage(jid, {
          text: payload.text,
          footer: payload.footer,
          buttons,
          headerType: 1,
        });
        return true;
      } catch (e3) {
        console.error('[M1] Fallback botões falhou:', e3.message);
      }
    }
    // Fallback 3: texto puro
    if (payload.text) {
      try {
        await sock.sendMessage(jid, {
          text: payload.text + (payload.footer ? `\n\n_${payload.footer}_` : ''),
        });
        return true;
      } catch (e4) {
        console.error('[M1] Fallback texto falhou:', e4.message);
      }
    }
    return false;
  }
}

// ============================================================================
// EXTRAÇÃO DE ID DE BOTÃO
// ============================================================================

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

// ============================================================================
// FLUXO: USUÁRIO NÃO LIBERADO / LIBERADO
// ============================================================================

let _routerCallback = null;
function setRouter(cb) { _routerCallback = cb; }

async function handleUserMessage(sock, msg) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return;
  if (msg.key.fromMe) return;

  let user;
  try {
    user = await getUser(jid);
    await updateUserName(jid, msg.pushName);
  } catch (err) {
    console.error('[M1] Erro ao obter usuário:', err.message);
    return;
  }

  const config = await loadConfig();
  let state;
  try { state = await getState(jid); } catch { state = { module: null, state: null, data: {} }; }

  // Se o estado atual pertence a outro módulo, delegar
  if (state.module && state.module !== 'm1' && _routerCallback) {
    try { return await _routerCallback({ jid, user, state, msg, sock }); }
    catch (err) { console.error('[M1] Erro no router:', err.message); }
  }

  // Não liberado
  if (!user.access_granted) {
    await safeSend(sock, jid, buildAccessRestrictedMessage(config));
    await setState(jid, 'm1', 'awaiting_verify');
    return;
  }

  // Liberado — boas-vindas (uma vez) e menu
  await handleGrantedUser(sock, jid, user, config);
}

async function handleGrantedUser(sock, jid, user, config) {
  // Boas-vindas: envio único via UPDATE atômico
  if (!user.welcome_sent) {
    let shouldSendWelcome = false;
    try { shouldSendWelcome = await markWelcomeSent(jid); }
    catch (err) { console.error('[M1] Erro ao marcar welcome:', err.message); }
    if (shouldSendWelcome) {
      const welcome = buildWelcomeMessage(config, user);
      await safeSend(sock, jid, welcome);
    }
  }
  const menu = buildMainMenuMessage(config);
  await safeSend(sock, jid, menu);
  await setState(jid, 'm1', 'main_menu');
}

// ============================================================================
// CLIQUE DE BOTÃO
// ============================================================================

async function handleButtonClick(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return;
  let user;
  try { user = await getUser(jid); }
  catch (err) { console.error('[M1] Erro ao obter usuário no clique:', err.message); return; }
  const config = await loadConfig();

  // Botão Verificar Participação
  if (buttonId === M1_IDS.BTN_VERIFY) {
    if (user.access_granted) {
      return handleGrantedUser(sock, jid, user, config);
    }
    return handleVerifyButton(sock, msg, jid, config);
  }

  // Qualquer outro botão exige acesso liberado
  if (!user.access_granted) {
    return safeSend(sock, jid, buildAccessRestrictedMessage(config));
  }

  // Botões do menu principal
  return handleMainMenuButton(sock, msg, jid, buttonId, config);
}

async function handleVerifyButton(sock, msg, jid, config) {
  // Anti-duplicidade: já liberado
  let user;
  try { user = await getUser(jid); } catch { return; }
  if (user.access_granted) {
    return handleGrantedUser(sock, jid, user, config);
  }

  const [groupRes, channelRes] = await Promise.all([
    verifyGroupMembership(sock, config.groupJid, jid),
    verifyChannelMembership(sock, config.channelJid, jid),
  ]);

  let inGroup = false;
  let inChannel = false;
  let techLimit = false;
  let techReason = '';

  if (groupRes.status === 'ok') inGroup = groupRes.inGroup;
  else { techLimit = true; techReason = groupRes.reason || groupRes.error || 'grupo não verificável'; }

  if (channelRes.status === 'ok') inChannel = channelRes.inChannel;
  else {
    if (techLimit) techReason += ' | ' + (channelRes.reason || channelRes.error || 'canal não verificável');
    else { techLimit = true; techReason = channelRes.reason || channelRes.error || 'canal não verificável'; }
  }

  // Limitação técnica: NÃO liberar automaticamente
  if (techLimit) {
    await logVerificationAttempt(jid, inChannel, inGroup, false).catch(() => {});
    console.warn(`[M1] Verificação limitada para ${jid}: ${techReason}`);
    await safeSend(sock, jid, buildVerifyTechLimitMessage(config));
    return;
  }

  // Ambos verificados e presentes
  if (inGroup && inChannel) {
    try {
      await setAccessGranted(jid, true);
      await logVerificationAttempt(jid, inChannel, inGroup, true).catch(() => {});
    } catch (err) {
      console.error('[M1] Erro ao liberar acesso:', err.message);
      return;
    }
    const freshUser = await getUser(jid);
    return handleGrantedUser(sock, jid, freshUser, config);
  }

  // Verificação pendente
  await logVerificationAttempt(jid, inChannel, inGroup, false).catch(() => {});
  const pending = buildVerifyPendingMessage(config, inChannel, inGroup);
  await safeSend(sock, jid, pending);
  await setState(jid, 'm1', 'awaiting_verify');
}

async function handleMainMenuButton(sock, msg, jid, buttonId, config) {
  const button = config.buttons[buttonId];
  if (!button) {
    console.warn(`[M1] Botão desconhecido: ${buttonId}`);
    return;
  }

  // Persistir destino para o módulo subsequente
  try {
    await setState(jid, 'm1', 'menu_action', {
      buttonId,
      action: button.action,
      target: button.target || null,
      flowId: button.flowId || null,
      ts: Date.now(),
    });
  } catch (err) {
    console.error('[M1] Erro ao salvar estado de ação:', err.message);
  }

  // Notificar o roteador principal (módulos 2..12)
  if (_routerCallback) {
    try {
      return await _routerCallback({ jid, msg, sock, action: button.action, target: button.target, flowId: button.flowId, buttonId });
    } catch (err) {
      console.error('[M1] Erro ao delegar ação de menu:', err.message);
    }
  }

  // Sem roteador ainda (módulos futuros não carregados) — apenas registrar
  console.log(`[M1] Ação registrada para ${jid}: ${button.action} -> ${button.target || button.flowId || 'n/d'}`);
}

// ============================================================================
// ANTI-DUPLICIDADE E ENTRADA PÚBLICA
// ============================================================================

const _processedMsgKeys = new Set();
function _seen(key) {
  if (_processedMsgKeys.has(key)) return true;
  _processedMsgKeys.add(key);
  if (_processedMsgKeys.size > 5000) {
    const arr = Array.from(_processedMsgKeys);
    _processedMsgKeys.clear();
    arr.slice(-2500).forEach(k => _processedMsgKeys.add(k));
  }
  return false;
}

let _initialized = false;

async function init() {
  if (_initialized) return;
  await initSchema();
  _initialized = true;
  console.log('[M1] Módulo 1 inicializado.');
}

async function onMessage(sock, msg) {
  if (!msg?.key?.remoteJid) return;
  const key = `${msg.key.remoteJid}|${msg.key.id}`;
  if (_seen(key)) return;

  try {
    const buttonId = extractButtonId(msg);
    if (buttonId) {
      await handleButtonClick(sock, msg, buttonId);
    } else {
      await handleUserMessage(sock, msg);
    }
  } catch (err) {
    console.error('[M1] Erro em onMessage:', err.message, err.stack);
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  M1_IDS,
  M1_DEFAULT_CONFIG,
  init,
  onMessage,
  setRouter,
  loadConfig,
  invalidateConfigCache,
  // helpers reutilizáveis pelos módulos futuros
  getUser,
  updateUserName,
  setAccessGranted,
  markWelcomeSent,
  getState,
  setState,
  logVerificationAttempt,
  normalizeJid,
  bareNumber,
  safeSend,
  renderTemplate,
  buildButtons,
  verifyGroupMembership,
  verifyChannelMembership,
};

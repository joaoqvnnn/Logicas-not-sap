'use strict';

// ============================================================================
// MÓDULO 4 — PAINEL MEMBER — MINHA CONTA, PDF DE COMPRAS, RESGATE DE BÔNUS
// Dependências: pg, crypto (nativo), pdfkit (para geração de PDF)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1), Módulo 3 (tabela m3_purchases),
//   Módulo 7 (popula email/password/expires_at em m3_purchases)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
let PDFDocument = null;
try {
  PDFDocument = require('pdfkit');
} catch (e) {
  console.warn('[M4] pdfkit não instalado. Execute: npm install pdfkit');
}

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
  const tbls = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  const set = new Set(tbls.rows.map((r) => r.tablename));

  if (set.has('users')) {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance NUMERIC(12,2) DEFAULT 0`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'Cliente'`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer TEXT`);
  }
  if (set.has('m3_purchases')) {
    await db.query(`ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS email TEXT`);
    await db.query(`ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS password TEXT`);
    await db.query(`ALTER TABLE m3_purchases ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS m4_bonus_conversions (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      converted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m4_bonus_conv_jid ON m4_bonus_conversions(jid);

    CREATE TABLE IF NOT EXISTS m4_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M4_IDS = {
  MSG_ACCOUNT: 'm4_msg_account',
  MSG_PDF_CAPTION: 'm4_msg_pdf_caption',
  MSG_BONUS_PROMPT: 'm4_msg_bonus_prompt',
  MSG_BONUS_CANCELLED: 'm4_msg_bonus_cancelled',
  MSG_BONUS_INVALID: 'm4_msg_bonus_invalid',
  MSG_BONUS_SUCCESS: 'm4_msg_bonus_success',

  BTN_MY_PURCHASES: 'm4_btn_my_purchases',
  BTN_REDEEM_BONUS: 'm4_btn_redeem_bonus',
  BTN_BACK_MENU: 'm4_btn_back_menu',
  BTN_CANCEL_BONUS: 'm4_btn_cancel_bonus',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M4_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  minBonus: 1,
  bonusTimeoutSeconds: 80,
  messages: {
    [M4_IDS.MSG_ACCOUNT]: {
      body:
        '📋 SUA CONTA\n\n' +
        '━━━━━━━━━━━━━━━━━━\n\n' +
        '👤 Nome: {nome_do_zap}\n' +
        '🆔 ID: {ID_USUARIO}\n' +
        '📱 Número: {numero_do_usuario}\n\n' +
        '📢 Indicador: {INDICADOR}\n' +
        '🏷️ Cargo: {CARGO}\n' +
        '💰 Saldo: R$ {SALDO_ATUAL}\n' +
        '💎 Bônus: R$ {SALDO_BONUS}\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M4_IDS.MSG_PDF_CAPTION]: {
      body: '🛍️ Histórico de Compras\n\nSegue em anexo o PDF com todas as suas compras e credenciais.',
    },
    [M4_IDS.MSG_BONUS_PROMPT]: {
      body:
        '💎 RESGATAR BÔNUS\n\n' +
        '⏳ Você possui R$ {SALDO_BONUS} em bônus.\n\n' +
        'Informe a quantidade que deseja converter em saldo.\n\n' +
        'Você tem {SEGUNDOS} segundos para responder.',
    },
    [M4_IDS.MSG_BONUS_CANCELLED]: {
      body:
        '❌ RESGATE CANCELADO\n\n' +
        'Seus bônus continuam disponíveis: R$ {SALDO_BONUS}',
    },
    [M4_IDS.MSG_BONUS_INVALID]: {
      body:
        '⚠️ Valor inválido.\n\n' +
        'Digite um valor entre R$ {VALOR_MINIMO_BONUS} e R$ {VALOR_MAXIMO_BONUS} ou envie /cancelar:',
    },
    [M4_IDS.MSG_BONUS_SUCCESS]: {
      body:
        '🎉 BÔNUS RESGATADO COM SUCESSO!\n\n' +
        '💎 Bônus resgatado: R$ {VALOR_RESGATADO}\n' +
        '💰 Novo saldo: R$ {NOVO_SALDO}',
    },
  },
  buttons: {
    [M4_IDS.BTN_MY_PURCHASES]: { name: '🛍️ Minhas Compras', type: 'quick_reply', action: 'open_purchases', active: true },
    [M4_IDS.BTN_REDEEM_BONUS]: { name: '💎 Resgatar Bônus', type: 'quick_reply', action: 'redeem_bonus', active: true },
    [M4_IDS.BTN_BACK_MENU]: { name: '🏠 Menu Principal', type: 'quick_reply', action: 'back_main_menu', active: true },
    [M4_IDS.BTN_CANCEL_BONUS]: { name: '❌ Cancelar', type: 'quick_reply', action: 'cancel_bonus', active: true },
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
      `SELECT key, value FROM m4_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M4] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M4_DEFAULT_CONFIG));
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
  if (!_m1) throw new Error('[M4] Módulo 1 não vinculado. Chame bindM1(require("./membro_01")).');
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

function formatAmount(value) {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

function formatBRL(value) {
  return `R$ ${formatAmount(value)}`;
}

function formatDateBR(date) {
  if (!date) return '-';
  try {
    return new Date(date).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return String(date);
  }
}

function parseAmount(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\s/g, '').replace(/[Rr]\$/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  return n;
}

// ----------------------------------------------------------------------------
// CONSULTAS
// ----------------------------------------------------------------------------

async function getUserExtras(jid) {
  try {
    const db = getPool();
    const res = await db.query(
      'SELECT id, role, referrer, bonus_balance FROM users WHERE jid = $1',
      [normalizeJid(jid)]
    );
    if (res.rows.length === 0) return { id: null, role: 'Cliente', referrer: null, bonus_balance: 0 };
    return res.rows[0];
  } catch (err) {
    console.error('[M4] Erro ao consultar extras:', err.message);
    return { id: null, role: 'Cliente', referrer: null, bonus_balance: 0 };
  }
}

async function getUserPurchases(jid) {
  try {
    const db = getPool();
    const res = await db.query(
      'SELECT * FROM m3_purchases WHERE jid = $1 ORDER BY created_at DESC',
      [normalizeJid(jid)]
    );
    return res.rows;
  } catch (err) {
    console.error('[M4] Erro ao buscar compras:', err.message);
    return [];
  }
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
// TELA PRINCIPAL DA CONTA
// ----------------------------------------------------------------------------

async function openAccount(sock, jid) {
  const config = await loadConfig();
  let user;
  try { user = await getUser(jid); }
  catch (err) {
    console.error('[M4] Erro ao obter usuário:', err.message);
    return;
  }
  if (!user.access_granted) return;

  const extras = await getUserExtras(jid);
  const msg = config.messages[M4_IDS.MSG_ACCOUNT];
  const body = renderTemplate(msg.body, {
    nome_do_zap: user.push_name || 'Usuário',
    ID_USUARIO: extras.id || '-',
    numero_do_usuario: bareNumber(jid),
    INDICADOR: extras.referrer || '-',
    CARGO: extras.role || 'Cliente',
    SALDO_ATUAL: formatAmount(user.balance || 0),
    SALDO_BONUS: formatAmount(extras.bonus_balance || user.bonus_balance || 0),
    NOME_DA_LOJA: config.storeName,
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M4_IDS.BTN_MY_PURCHASES].name,
          id: M4_IDS.BTN_MY_PURCHASES,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M4_IDS.BTN_REDEEM_BONUS].name,
          id: M4_IDS.BTN_REDEEM_BONUS,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M4_IDS.BTN_BACK_MENU].name,
          id: M4_IDS.BTN_BACK_MENU,
        }),
      },
    ],
  });
  await setState(jid, 'm4', 'account_view', {});
}

// ----------------------------------------------------------------------------
// GERAÇÃO DE PDF
// ----------------------------------------------------------------------------

async function generatePurchasePDF(config, user, purchases) {
  if (!PDFDocument) {
    throw new Error('Biblioteca pdfkit não instalada');
  }
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(20).text(config.storeName || 'Nossa Loja', { align: 'center' });
      doc.moveDown(0.5);
      doc.fontSize(14).text('Histórico de Compras e Credenciais', { align: 'center' });
      doc.moveDown(1);

      doc.fontSize(10);
      doc.text(`ID/número do usuário: ${bareNumber(user.jid)}`);
      doc.text(`Nome do usuário: ${user.push_name || 'Usuário'}`);
      doc.text(`Telefone: ${bareNumber(user.jid)}`);
      doc.text(`Data: ${formatDateBR(new Date())}`);
      doc.moveDown(1);

      if (!purchases || purchases.length === 0) {
        doc.moveDown(1);
        doc.fontSize(12).text('Você ainda não realizou nenhuma compra.', { align: 'center' });
      } else {
        purchases.forEach((p, idx) => {
          doc.moveDown(0.8);
          doc.fontSize(12).text(`Compra #${idx + 1}`, { underline: true });
          doc.fontSize(10);
          doc.text(`Produto: ${p.product_name || '-'}`);
          doc.text(`Valor: ${formatBRL(p.price_paid)}`);
          doc.text(`Data da solicitação: ${formatDateBR(p.created_at)}`);
          doc.text(`Data de expiração: ${p.expires_at ? formatDateBR(p.expires_at) : '-'}`);
          doc.text(`E-mail da compra: ${p.email || '-'}`);
          doc.text(`Senha da compra: ${p.password || '-'}`);
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function sendPurchaseHistory(sock, jid) {
  const config = await loadConfig();
  let user;
  try { user = await getUser(jid); }
  catch (err) {
    console.error('[M4] Erro ao obter usuário:', err.message);
    return;
  }
  if (!user.access_granted) return;

  if (!PDFDocument) {
    await safeSend(sock, jid, {
      text: '⚠️ Sistema de geração de PDF indisponível no momento.',
      footer: config.storeName,
    });
    return;
  }

  const purchases = await getUserPurchases(jid);

  let pdfBuffer;
  try {
    pdfBuffer = await generatePurchasePDF(config, user, purchases);
  } catch (err) {
    console.error('[M4] Erro ao gerar PDF:', err.message);
    await safeSend(sock, jid, {
      text: '❌ Erro ao gerar o PDF. Tente novamente.',
      footer: config.storeName,
    });
    return;
  }

  const fileName = `compras_${bareNumber(jid)}.pdf`;
  const caption = config.messages[M4_IDS.MSG_PDF_CAPTION].body;

  try {
    await sock.sendMessage(jid, {
      document: pdfBuffer,
      mimetype: 'application/pdf',
      fileName,
      caption,
    });
  } catch (err) {
    console.error('[M4] Erro ao enviar PDF:', err.message);
    await safeSend(sock, jid, {
      text: '❌ Erro ao enviar o PDF. Tente novamente.',
      footer: config.storeName,
    });
  }
}

// ----------------------------------------------------------------------------
// RESGATE DE BÔNUS
// ----------------------------------------------------------------------------

const _bonusTimers = new Map();

function clearBonusTimer(jid) {
  if (_bonusTimers.has(jid)) {
    clearTimeout(_bonusTimers.get(jid));
    _bonusTimers.delete(jid);
  }
}

async function openBonusRedemption(sock, jid) {
  const config = await loadConfig();
  let user;
  try { user = await getUser(jid); }
  catch (err) {
    console.error('[M4] Erro ao obter usuário:', err.message);
    return;
  }
  if (!user.access_granted) return;

  const extras = await getUserExtras(jid);
  const bonusBalance = Number(extras.bonus_balance || user.bonus_balance || 0);
  const timeoutSec = Number(config.bonusTimeoutSeconds || 80);
  const deadlineIso = new Date(Date.now() + timeoutSec * 1000).toISOString();

  clearBonusTimer(jid);
  await setState(jid, 'm4', 'awaiting_bonus_amount', { deadline: deadlineIso });

  const body = renderTemplate(config.messages[M4_IDS.MSG_BONUS_PROMPT].body, {
    SALDO_BONUS: formatAmount(bonusBalance),
    SEGUNDOS: timeoutSec,
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M4_IDS.BTN_CANCEL_BONUS].name,
          id: M4_IDS.BTN_CANCEL_BONUS,
        }),
      },
    ],
  });

  const timerId = setTimeout(async () => {
    _bonusTimers.delete(jid);
    try {
      const st = await getState(jid);
      if (!st || st.module !== 'm4' || st.state !== 'awaiting_bonus_amount') return;
      const freshExtras = await getUserExtras(jid);
      const cancelBody = renderTemplate(config.messages[M4_IDS.MSG_BONUS_CANCELLED].body, {
        SALDO_BONUS: formatAmount(freshExtras.bonus_balance || 0),
      });
      await safeSend(sock, jid, { text: cancelBody, footer: config.storeName });
      await setState(jid, 'm1', 'main_menu');
    } catch (err) {
      console.error('[M4] Erro no timeout de bônus:', err.message);
    }
  }, timeoutSec * 1000);
  _bonusTimers.set(jid, timerId);
}

async function processBonusConversion(sock, jid, amount) {
  const config = await loadConfig();
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const userRes = await client.query('SELECT * FROM users WHERE jid = $1 FOR UPDATE', [normalizeJid(jid)]);
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return;
    }
    const user = userRes.rows[0];
    const bonus = Number(user.bonus_balance || 0);

    if (bonus < amount || amount <= 0) {
      await client.query('ROLLBACK');
      const invalidBody = renderTemplate(config.messages[M4_IDS.MSG_BONUS_INVALID].body, {
        VALOR_MINIMO_BONUS: formatAmount(config.minBonus || 1),
        VALOR_MAXIMO_BONUS: formatAmount(bonus),
      });
      await safeSend(sock, jid, { text: invalidBody, footer: config.storeName });
      return;
    }

    const newBonus = bonus - amount;
    const newBalance = Number(user.balance || 0) + amount;

    await client.query(
      'UPDATE users SET bonus_balance = $1, balance = $2, updated_at = NOW() WHERE jid = $3',
      [newBonus, newBalance, normalizeJid(jid)]
    );

    const convId = `m4bc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await client.query(
      'INSERT INTO m4_bonus_conversions (id, jid, amount, converted_at) VALUES ($1, $2, $3, NOW())',
      [convId, normalizeJid(jid), amount]
    );

    await client.query('COMMIT');

    const successBody = renderTemplate(config.messages[M4_IDS.MSG_BONUS_SUCCESS].body, {
      VALOR_RESGATADO: formatAmount(amount),
      NOVO_SALDO: formatAmount(newBalance),
    });

    await safeSend(sock, jid, {
      text: successBody,
      footer: config.storeName,
      interactiveButtons: [
        {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: config.buttons[M4_IDS.BTN_BACK_MENU].name,
            id: M4_IDS.BTN_BACK_MENU,
          }),
        },
      ],
    });

    await setState(jid, 'm4', 'bonus_redeemed', {});
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[M4] Erro na conversão de bônus:', err.message);
    await safeSend(sock, jid, { text: '❌ Erro ao processar resgate. Tente novamente.' });
  } finally {
    client.release();
  }
}

async function handleBonusCancel(sock, jid) {
  clearBonusTimer(jid);
  const config = await loadConfig();
  const extras = await getUserExtras(jid);
  const cancelBody = renderTemplate(config.messages[M4_IDS.MSG_BONUS_CANCELLED].body, {
    SALDO_BONUS: formatAmount(extras.bonus_balance || 0),
  });
  await safeSend(sock, jid, { text: cancelBody, footer: config.storeName });
  await setState(jid, 'm1', 'main_menu');
}

async function handleBonusText(sock, msg) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return;
  const state = await getState(jid);
  if (!state || state.module !== 'm4' || state.state !== 'awaiting_bonus_amount') return;

  const config = await loadConfig();
  const extras = await getUserExtras(jid);
  const bonusBalance = Number(extras.bonus_balance || 0);

  if (state.data && state.data.deadline) {
    const deadlineMs = new Date(state.data.deadline).getTime();
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      await handleBonusCancel(sock, jid);
      return;
    }
  }

  const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
  if (!text) return;

  if (text.toLowerCase() === '/cancelar') {
    await handleBonusCancel(sock, jid);
    return;
  }

  const amount = parseAmount(text);
  const min = Number(config.minBonus || 1);
  const max = bonusBalance;

  if (amount === null || !Number.isFinite(amount) || amount < min || amount > max) {
    const invalidBody = renderTemplate(config.messages[M4_IDS.MSG_BONUS_INVALID].body, {
      VALOR_MINIMO_BONUS: formatAmount(min),
      VALOR_MAXIMO_BONUS: formatAmount(max),
    });
    await safeSend(sock, jid, { text: invalidBody, footer: config.storeName });
    return;
  }

  clearBonusTimer(jid);
  await processBonusConversion(sock, jid, amount);
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  if (buttonId === M4_IDS.BTN_MY_PURCHASES) {
    await sendPurchaseHistory(sock, jid);
    return true;
  }
  if (buttonId === M4_IDS.BTN_REDEEM_BONUS) {
    await openBonusRedemption(sock, jid);
    return true;
  }
  if (buttonId === M4_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }
  if (buttonId === M4_IDS.BTN_CANCEL_BONUS) {
    await handleBonusCancel(sock, jid);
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
  console.log('[M4] Módulo 4 inicializado.');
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

  let state;
  try { state = await getState(jid); } catch { state = null; }

  if (state && state.module === 'm4') {
    if (state.state === 'awaiting_bonus_amount') {
      await handleBonusText(sock, msg);
      return true;
    }
    await sendMainMenu(sock, jid);
    return true;
  }

  return false;
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  M4_IDS,
  M4_DEFAULT_CONFIG,
  bindM1,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  openAccount,
  sendPurchaseHistory,
  openBonusRedemption,
  sendMainMenu,
  clearBonusTimer,
  formatAmount,
  formatBRL,
  parseAmount,
};

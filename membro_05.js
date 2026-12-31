'use strict';

// ============================================================================
// MÓDULO 5 — PAINEL MEMBER — ÁREA DE ASSOCIADOS
// Dependências: pg, crypto (nativo)
// Variáveis de ambiente: DATABASE_URL, DATABASE_SSL
// Integração: Módulo 1 (bindM1), Módulo 3 (m3_purchases), Módulo 4 (bonus_balance)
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
  const tbls = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  const set = new Set(tbls.rows.map((r) => r.tablename));

  if (set.has('users')) {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_referral_code TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_percent NUMERIC(5,2) DEFAULT 10`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance NUMERIC(12,2) DEFAULT 0`);
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS m5_commissions (
      id TEXT PRIMARY KEY,
      indicador_jid TEXT NOT NULL,
      indicado_jid TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      sale_amount NUMERIC(12,2) NOT NULL,
      percent NUMERIC(5,2) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_m5_comm_opid ON m5_commissions(operation_id);
    CREATE INDEX IF NOT EXISTS idx_m5_comm_indicador ON m5_commissions(indicador_jid);

    CREATE TABLE IF NOT EXISTS m5_conversions (
      id TEXT PRIMARY KEY,
      jid TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      converted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_m5_conv_jid ON m5_conversions(jid);

    CREATE TABLE IF NOT EXISTS m5_configs (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES
// ----------------------------------------------------------------------------

const M5_IDS = {
  MSG_AREA: 'm5_msg_area',
  MSG_CODE_APPLIED: 'm5_msg_code_applied',
  MSG_CODE_APPLIED_PENDING: 'm5_msg_code_applied_pending',
  MSG_CODE_DUPLICATE: 'm5_msg_code_duplicate',
  MSG_CODE_INVALID: 'm5_msg_code_invalid',
  MSG_CODE_SELF: 'm5_msg_code_self',
  MSG_CODE_NOT_FOUND: 'm5_msg_code_not_found',
  MSG_COMMISSION_NOTIFY: 'm5_msg_commission_notify',
  MSG_NO_COMMISSION: 'm5_msg_no_commission',
  MSG_CONVERT_PROMPT: 'm5_msg_convert_prompt',
  MSG_CONVERT_CANCELLED: 'm5_msg_convert_cancelled',
  MSG_CONVERT_INVALID: 'm5_msg_convert_invalid',
  MSG_CONVERT_SUCCESS: 'm5_msg_convert_success',

  BTN_COPY_LINK: 'm5_btn_copy_link',
  BTN_CONVERT: 'm5_btn_convert',
  BTN_BACK_MENU: 'm5_btn_back_menu',
  BTN_CANCEL_CONVERT: 'm5_btn_cancel_convert',
  BTN_GO_ACCOUNT: 'm5_btn_go_account',
};

// ----------------------------------------------------------------------------
// CONFIGURAÇÃO PADRÃO
// ----------------------------------------------------------------------------

const M5_DEFAULT_CONFIG = {
  storeName: 'Nossa Loja',
  botNumber: null,
  minCommission: 1,
  convertTimeoutSeconds: 80,
  defaultCommissionPercent: 10,
  messages: {
    [M5_IDS.MSG_AREA]: {
      body:
        '💼 ÁREA DO ASSOCIADO\n\n' +
        '━━━━━━━❰✭❱━━━━━━━\n\n' +
        '🔗 SEU LINK DE INDICAÇÃO:\n\n' +
        '{LINK_DE_INDICACAO}\n\n' +
        '(Clique e abra uma conversa já com seu código de indicação pronto!)\n\n' +
        '━━━━━━━❰✭❱━━━━━━━\n\n' +
        '🆔 CÓDIGO DE INDICAÇÃO:\n\n' +
        '{CODIGO_INDICACAO}\n\n' +
        '━━━━━━━❰✭❱━━━━━━━\n\n' +
        '📊 ESTATÍSTICAS DO ASSOCIADO\n\n' +
        '💰 Bônus/Saldo Atual: R$ {SALDO_BONUS}\n' +
        '👥 Total de Indicados: {TOTAL_INDICADOS}\n' +
        '📈 Percentual de Ganho Sobre Vendas: {PERCENTUAL_GANHO}%\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M5_IDS.MSG_CODE_APPLIED]: {
      body: '✅ Código de indicação aplicado com sucesso!\n\nVocê foi indicado por: {nome_do_indicador}',
    },
    [M5_IDS.MSG_CODE_APPLIED_PENDING]: {
      body: '✅ Código de indicação aplicado com sucesso!\n\nVocê foi indicado por: {nome_do_indicador}',
    },
    [M5_IDS.MSG_CODE_DUPLICATE]: {
      body: '⚠️ Você já possui um indicador vinculado.\n\nNão é possível aplicar outro código de indicação.',
    },
    [M5_IDS.MSG_CODE_INVALID]: {
      body: '⚠️ Código de indicação inválido.',
    },
    [M5_IDS.MSG_CODE_SELF]: {
      body: '⚠️ Você não pode usar seu próprio código de indicação.',
    },
    [M5_IDS.MSG_CODE_NOT_FOUND]: {
      body: '⚠️ Indicador não encontrado. Verifique o código e tente novamente.',
    },
    [M5_IDS.MSG_COMMISSION_NOTIFY]: {
      body:
        '💸 NOVA COMISSÃO RECEBIDA!\n\n' +
        '👤 Indicado: {nome_do_indicado}\n' +
        '🛒 Ação: {TIPO_OPERACAO}\n' +
        '💰 Valor da comissão: R$ {VALOR_COMISSAO}\n' +
        '💼 Bônus acumulado: R$ {SALDO_BONUS}\n\n' +
        '{NOME_DA_LOJA}',
    },
    [M5_IDS.MSG_NO_COMMISSION]: {
      body: '💵 Você não possui comissões disponíveis para conversão.',
    },
    [M5_IDS.MSG_CONVERT_PROMPT]: {
      body:
        '💵 CONVERTER COMISSÃO\n\n' +
        '⏳ Você possui R$ {SALDO_COMISSAO} em comissões.\n\n' +
        'Informe a quantidade que deseja converter em saldo.\n\n' +
        'Você tem {SEGUNDOS} segundos para responder.',
    },
    [M5_IDS.MSG_CONVERT_CANCELLED]: {
      body:
        '❌ CONVERSÃO CANCELADA\n\n' +
        'Suas comissões continuam disponíveis: R$ {SALDO_COMISSAO}',
    },
    [M5_IDS.MSG_CONVERT_INVALID]: {
      body:
        '⚠️ Valor inválido.\n\n' +
        'Digite um valor entre R$ {VALOR_MINIMO_COMISSAO} e R$ {VALOR_MAXIMO_COMISSAO} ou envie /cancelar:',
    },
    [M5_IDS.MSG_CONVERT_SUCCESS]: {
      body:
        '🎉 COMISSÃO CONVERTIDA COM SUCESSO!\n\n' +
        '💵 Comissão convertida: R$ {VALOR_CONVERTIDO}\n' +
        '💰 Novo saldo: R$ {NOVO_SALDO}',
    },
  },
  buttons: {
    [M5_IDS.BTN_COPY_LINK]: { name: '📋 Copiar Link de Indicação', type: 'cta_copy', active: true },
    [M5_IDS.BTN_CONVERT]: { name: '💵 Converter Comissão', type: 'quick_reply', active: true },
    [M5_IDS.BTN_BACK_MENU]: { name: '🏠 Menu Principal', type: 'quick_reply', active: true },
    [M5_IDS.BTN_CANCEL_CONVERT]: { name: '❌ Cancelar', type: 'quick_reply', active: true },
    [M5_IDS.BTN_GO_ACCOUNT]: { name: '📋 Minha Conta', type: 'quick_reply', active: true },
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
      `SELECT key, value FROM m5_configs WHERE key IN ('root','messages','buttons')`
    );
    for (const r of res.rows) {
      if (r.key === 'root') root = r.value;
      else if (r.key === 'messages') messages = r.value;
      else if (r.key === 'buttons') buttons = r.value;
    }
  } catch (e) {
    console.error('[M5] Erro ao carregar config:', e.message);
  }
  const merged = JSON.parse(JSON.stringify(M5_DEFAULT_CONFIG));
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
  if (!_m1) throw new Error('[M5] Módulo 1 não vinculado. Chame bindM1(require("./membro_01")).');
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

function parseAmount(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\s/g, '').replace(/[Rr]\$/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  return n;
}

function getBotNumber(sock, config) {
  if (config && config.botNumber) return String(config.botNumber);
  try {
    if (sock && sock.user && sock.user.id) return bareNumber(sock.user.id);
  } catch (e) { /* ignore */ }
  return null;
}

function buildReferralCode(jid) {
  return `BONUS_COD_${bareNumber(jid)}`;
}

function buildReferralLink(sock, jid, config) {
  const code = buildReferralCode(jid);
  const botNum = getBotNumber(sock, config);
  const target = botNum || bareNumber(jid);
  return `https://wa.me/${target}?text=${encodeURIComponent(code)}`;
}

function extractReferralCode(text) {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^BONUS_COD_(\d+)$/);
  return m ? m[1] : null;
}

// ----------------------------------------------------------------------------
// MENU PRINCIPAL (delegação)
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

async function goToAccount(sock, jid) {
  try {
    const m4 = require('./membro_04');
    if (m4 && typeof m4.openAccount === 'function') {
      await m4.openAccount(sock, jid);
      return true;
    }
  } catch (e) {
    console.warn('[M5] Módulo 4 não disponível:', e.message);
  }
  return false;
}

// ----------------------------------------------------------------------------
// ÁREA DO ASSOCIADO
// ----------------------------------------------------------------------------

async function getAffiliateStats(sock, jid, config) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  const userRes = await db.query(
    'SELECT jid, push_name, bonus_balance, commission_percent FROM users WHERE jid = $1',
    [normalized]
  );
  const user = userRes.rows[0] || {};
  const refRes = await db.query(
    'SELECT COUNT(*)::int AS c FROM users WHERE referrer = $1',
    [normalized]
  );
  const totalReferrals = refRes.rows[0]?.c || 0;
  const percent = Number(user.commission_percent || config.defaultCommissionPercent || 10);
  const bonus = Number(user.bonus_balance || 0);

  return {
    code: buildReferralCode(jid),
    link: buildReferralLink(sock, jid, config),
    totalReferrals,
    percent,
    bonus,
  };
}

async function openArea(sock, jid) {
  const config = await loadConfig();
  let user;
  try { user = await getUser(jid); }
  catch (err) {
    console.error('[M5] Erro ao obter usuário:', err.message);
    return;
  }
  if (!user.access_granted) return;

  const stats = await getAffiliateStats(sock, jid, config);
  const body = renderTemplate(config.messages[M5_IDS.MSG_AREA].body, {
    LINK_DE_INDICACAO: stats.link,
    CODIGO_INDICACAO: stats.code,
    SALDO_BONUS: formatAmount(stats.bonus),
    TOTAL_INDICADOS: stats.totalReferrals,
    PERCENTUAL_GANHO: stats.percent,
    NOME_DA_LOJA: config.storeName,
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'cta_copy',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M5_IDS.BTN_COPY_LINK].name,
          copy_code: stats.link,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M5_IDS.BTN_CONVERT].name,
          id: M5_IDS.BTN_CONVERT,
        }),
      },
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M5_IDS.BTN_BACK_MENU].name,
          id: M5_IDS.BTN_BACK_MENU,
        }),
      },
    ],
  });
  await setState(jid, 'm5', 'area_view', {});
}

// ----------------------------------------------------------------------------
// APLICAÇÃO DE CÓDIGO DE INDICAÇÃO
// ----------------------------------------------------------------------------

async function applyReferralCode(sock, jid, code) {
  const config = await loadConfig();
  const db = getPool();
  const normalized = normalizeJid(jid);

  const indicadorNumber = extractReferralCode(code);
  if (!indicadorNumber) {
    await safeSend(sock, jid, {
      text: config.messages[M5_IDS.MSG_CODE_INVALID].body,
      footer: config.storeName,
    });
    return false;
  }

  const indicadorJid = `${indicadorNumber}@s.whatsapp.net`;

  if (indicadorJid === normalized) {
    await safeSend(sock, jid, {
      text: config.messages[M5_IDS.MSG_CODE_SELF].body,
      footer: config.storeName,
    });
    return false;
  }

  const indRes = await db.query('SELECT jid, push_name FROM users WHERE jid = $1', [indicadorJid]);
  if (indRes.rows.length === 0) {
    await safeSend(sock, jid, {
      text: config.messages[M5_IDS.MSG_CODE_NOT_FOUND].body,
      footer: config.storeName,
    });
    return false;
  }
  const indicador = indRes.rows[0];

  const userRes = await db.query('SELECT * FROM users WHERE jid = $1', [normalized]);
  if (userRes.rows.length === 0) return false;
  const user = userRes.rows[0];

  if (user.referrer) {
    await safeSend(sock, jid, {
      text: config.messages[M5_IDS.MSG_CODE_DUPLICATE].body,
      footer: config.storeName,
    });
    return false;
  }

  if (!user.access_granted) {
    await db.query(
      'UPDATE users SET pending_referral_code = $1, updated_at = NOW() WHERE jid = $2',
      [code, normalized]
    );
    const body = renderTemplate(config.messages[M5_IDS.MSG_CODE_APPLIED_PENDING].body, {
      nome_do_indicador: indicador.push_name || 'Indicador',
    });
    await safeSend(sock, jid, { text: body, footer: config.storeName });
    return true;
  }

  await db.query(
    'UPDATE users SET referrer = $1, pending_referral_code = NULL, updated_at = NOW() WHERE jid = $2',
    [indicadorJid, normalized]
  );
  const body = renderTemplate(config.messages[M5_IDS.MSG_CODE_APPLIED].body, {
    nome_do_indicador: indicador.push_name || 'Indicador',
  });
  await safeSend(sock, jid, { text: body, footer: config.storeName });
  return true;
}

async function tryApplyPendingReferral(sock, jid) {
  const db = getPool();
  const normalized = normalizeJid(jid);
  try {
    const res = await db.query(
      'SELECT * FROM users WHERE jid = $1 AND pending_referral_code IS NOT NULL AND referrer IS NULL AND access_granted = TRUE',
      [normalized]
    );
    if (res.rows.length === 0) return;
    const user = res.rows[0];
    const code = user.pending_referral_code;
    const indicadorNumber = extractReferralCode(code);
    if (!indicadorNumber) {
      await db.query('UPDATE users SET pending_referral_code = NULL WHERE jid = $1', [normalized]);
      return;
    }
    const indicadorJid = `${indicadorNumber}@s.whatsapp.net`;
    if (indicadorJid === normalized) {
      await db.query('UPDATE users SET pending_referral_code = NULL WHERE jid = $1', [normalized]);
      return;
    }
    const indRes = await db.query('SELECT jid, push_name FROM users WHERE jid = $1', [indicadorJid]);
    if (indRes.rows.length === 0) {
      await db.query('UPDATE users SET pending_referral_code = NULL WHERE jid = $1', [normalized]);
      return;
    }
    await db.query(
      'UPDATE users SET referrer = $1, pending_referral_code = NULL, updated_at = NOW() WHERE jid = $2',
      [indicadorJid, normalized]
    );
    const config = await loadConfig();
    const body = renderTemplate(config.messages[M5_IDS.MSG_CODE_APPLIED].body, {
      nome_do_indicador: indRes.rows[0].push_name || 'Indicador',
    });
    await safeSend(sock, jid, { text: body, footer: config.storeName });
  } catch (err) {
    console.error('[M5] Erro ao aplicar indicação pendente:', err.message);
  }
}

// ----------------------------------------------------------------------------
// GERAÇÃO DE COMISSÃO
// ----------------------------------------------------------------------------

async function generateCommission(sock, { indicadoJid, operationType, operationId, saleAmount }) {
  if (!indicadoJid || !operationType || !operationId || !saleAmount) return null;
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const dupRes = await client.query(
      'SELECT id FROM m5_commissions WHERE operation_id = $1',
      [operationId]
    );
    if (dupRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return null;
    }

    const indRes = await client.query(
      'SELECT referrer FROM users WHERE jid = $1 FOR UPDATE',
      [normalizeJid(indicadoJid)]
    );
    if (indRes.rows.length === 0 || !indRes.rows[0].referrer) {
      await client.query('ROLLBACK');
      return null;
    }
    const indicadorJid = indRes.rows[0].referrer;

    if (indicadorJid === normalizeJid(indicadoJid)) {
      await client.query('ROLLBACK');
      return null;
    }

    const indicRes = await client.query(
      'SELECT * FROM users WHERE jid = $1 FOR UPDATE',
      [indicadorJid]
    );
    if (indicRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const indicador = indicRes.rows[0];
    const percent = Number(indicador.commission_percent || 10);
    const amount = Number(saleAmount) * percent / 100;
    if (amount <= 0) {
      await client.query('ROLLBACK');
      return null;
    }

    const commId = `m5c_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await client.query(
      `INSERT INTO m5_commissions
        (id, indicador_jid, indicado_jid, operation_type, operation_id, sale_amount, percent, amount, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())`,
      [commId, indicadorJid, normalizeJid(indicadoJid), operationType, operationId, saleAmount, percent, amount]
    );

    const newBonus = Number(indicador.bonus_balance || 0) + amount;
    await client.query(
      'UPDATE users SET bonus_balance = $1, updated_at = NOW() WHERE jid = $2',
      [newBonus, indicadorJid]
    );

    await client.query('COMMIT');

    if (sock) {
      try {
        const config = await loadConfig();
        const indUserRes = await db.query(
          'SELECT push_name FROM users WHERE jid = $1',
          [normalizeJid(indicadoJid)]
        );
        const indicadoName = indUserRes.rows[0]?.push_name || 'Usuário';

        const body = renderTemplate(config.messages[M5_IDS.MSG_COMMISSION_NOTIFY].body, {
          nome_do_indicado: indicadoName,
          TIPO_OPERACAO: operationType,
          VALOR_COMISSAO: formatAmount(amount),
          SALDO_BONUS: formatAmount(newBonus),
          NOME_DA_LOJA: config.storeName,
        });

        await safeSend(sock, indicadorJid, {
          text: body,
          footer: config.storeName,
          interactiveButtons: [
            {
              name: 'quick_reply',
              buttonParamsJson: JSON.stringify({
                display_text: '💼 Área de Associados',
                id: M5_IDS.MSG_AREA,
              }),
            },
            {
              name: 'quick_reply',
              buttonParamsJson: JSON.stringify({
                display_text: config.buttons[M5_IDS.BTN_CONVERT].name,
                id: M5_IDS.BTN_CONVERT,
              }),
            },
            {
              name: 'quick_reply',
              buttonParamsJson: JSON.stringify({
                display_text: config.buttons[M5_IDS.BTN_BACK_MENU].name,
                id: M5_IDS.BTN_BACK_MENU,
              }),
            },
          ],
        });
      } catch (err) {
        console.error('[M5] Erro ao enviar notificação de comissão:', err.message);
      }
    }

    return { id: commId, amount, indicadorJid, percent };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[M5] Erro ao gerar comissão:', err.message);
    return null;
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------------------------
// CONVERSÃO DE COMISSÃO
// ----------------------------------------------------------------------------

const _convertTimers = new Map();

function clearConvertTimer(jid) {
  if (_convertTimers.has(jid)) {
    clearTimeout(_convertTimers.get(jid));
    _convertTimers.delete(jid);
  }
}

async function openCommissionConversion(sock, jid) {
  const config = await loadConfig();
  const db = getPool();
  const normalized = normalizeJid(jid);

  const userRes = await db.query(
    'SELECT bonus_balance FROM users WHERE jid = $1',
    [normalized]
  );
  const bonus = Number(userRes.rows[0]?.bonus_balance || 0);

  if (bonus <= 0) {
    await safeSend(sock, jid, {
      text: config.messages[M5_IDS.MSG_NO_COMMISSION].body,
      footer: config.storeName,
      interactiveButtons: [
        {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: config.buttons[M5_IDS.BTN_GO_ACCOUNT].name,
            id: M5_IDS.BTN_GO_ACCOUNT,
          }),
        },
        {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: config.buttons[M5_IDS.BTN_BACK_MENU].name,
            id: M5_IDS.BTN_BACK_MENU,
          }),
        },
      ],
    });
    return;
  }

  const timeoutSec = Number(config.convertTimeoutSeconds || 80);
  const deadlineIso = new Date(Date.now() + timeoutSec * 1000).toISOString();

  clearConvertTimer(jid);
  await setState(jid, 'm5', 'awaiting_commission_amount', { deadline: deadlineIso });

  const body = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_PROMPT].body, {
    SALDO_COMISSAO: formatAmount(bonus),
    SEGUNDOS: timeoutSec,
  });

  await safeSend(sock, jid, {
    text: body,
    footer: config.storeName,
    interactiveButtons: [
      {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: config.buttons[M5_IDS.BTN_CANCEL_CONVERT].name,
          id: M5_IDS.BTN_CANCEL_CONVERT,
        }),
      },
    ],
  });

  const timerId = setTimeout(async () => {
    _convertTimers.delete(jid);
    try {
      const st = await getState(jid);
      if (!st || st.module !== 'm5' || st.state !== 'awaiting_commission_amount') return;
      const fresh = await db.query('SELECT bonus_balance FROM users WHERE jid = $1', [normalized]);
      const freshBonus = Number(fresh.rows[0]?.bonus_balance || 0);
      const cancelBody = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_CANCELLED].body, {
        SALDO_COMISSAO: formatAmount(freshBonus),
      });
      await safeSend(sock, jid, { text: cancelBody, footer: config.storeName });
      await setState(jid, 'm1', 'main_menu');
    } catch (err) {
      console.error('[M5] Erro no timeout de conversão:', err.message);
    }
  }, timeoutSec * 1000);
  _convertTimers.set(jid, timerId);
}

async function handleConvertCancel(sock, jid) {
  clearConvertTimer(jid);
  const config = await loadConfig();
  const db = getPool();
  const normalized = normalizeJid(jid);
  const res = await db.query('SELECT bonus_balance FROM users WHERE jid = $1', [normalized]);
  const bonus = Number(res.rows[0]?.bonus_balance || 0);
  const body = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_CANCELLED].body, {
    SALDO_COMISSAO: formatAmount(bonus),
  });
  await safeSend(sock, jid, { text: body, footer: config.storeName });
  await setState(jid, 'm1', 'main_menu');
}

async function processConversion(sock, jid, amount) {
  const config = await loadConfig();
  const db = getPool();
  const client = await db.connect();
  const normalized = normalizeJid(jid);
  try {
    await client.query('BEGIN');
    const userRes = await client.query('SELECT * FROM users WHERE jid = $1 FOR UPDATE', [normalized]);
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return;
    }
    const user = userRes.rows[0];
    const bonus = Number(user.bonus_balance || 0);
    const min = Number(config.minCommission || 1);

    if (bonus < amount || amount < min || amount <= 0) {
      await client.query('ROLLBACK');
      const invalidBody = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_INVALID].body, {
        VALOR_MINIMO_COMISSAO: formatAmount(min),
        VALOR_MAXIMO_COMISSAO: formatAmount(bonus),
      });
      await safeSend(sock, jid, { text: invalidBody, footer: config.storeName });
      return;
    }

    const newBonus = bonus - amount;
    const newBalance = Number(user.balance || 0) + amount;

    await client.query(
      'UPDATE users SET bonus_balance = $1, balance = $2, updated_at = NOW() WHERE jid = $3',
      [newBonus, newBalance, normalized]
    );

    const convId = `m5cv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await client.query(
      'INSERT INTO m5_conversions (id, jid, amount, converted_at) VALUES ($1, $2, $3, NOW())',
      [convId, normalized, amount]
    );

    await client.query('COMMIT');

    const successBody = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_SUCCESS].body, {
      VALOR_CONVERTIDO: formatAmount(amount),
      NOVO_SALDO: formatAmount(newBalance),
    });
    await safeSend(sock, jid, {
      text: successBody,
      footer: config.storeName,
      interactiveButtons: [
        {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: config.buttons[M5_IDS.BTN_BACK_MENU].name,
            id: M5_IDS.BTN_BACK_MENU,
          }),
        },
      ],
    });
    await setState(jid, 'm5', 'commission_converted', {});
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[M5] Erro na conversão de comissão:', err.message);
    await safeSend(sock, jid, { text: '❌ Erro ao processar conversão. Tente novamente.' });
  } finally {
    client.release();
  }
}

async function handleConvertText(sock, msg) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return;
  const state = await getState(jid);
  if (!state || state.module !== 'm5' || state.state !== 'awaiting_commission_amount') return;

  const config = await loadConfig();
  const db = getPool();
  const normalized = normalizeJid(jid);
  const res = await db.query('SELECT bonus_balance FROM users WHERE jid = $1', [normalized]);
  const bonus = Number(res.rows[0]?.bonus_balance || 0);

  if (state.data && state.data.deadline) {
    const deadlineMs = new Date(state.data.deadline).getTime();
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      await handleConvertCancel(sock, jid);
      return;
    }
  }

  const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
  if (!text) return;

  if (text.toLowerCase() === '/cancelar') {
    await handleConvertCancel(sock, jid);
    return;
  }

  const amount = parseAmount(text);
  const min = Number(config.minCommission || 1);

  if (amount === null || !Number.isFinite(amount) || amount < min || amount > bonus) {
    const invalidBody = renderTemplate(config.messages[M5_IDS.MSG_CONVERT_INVALID].body, {
      VALOR_MINIMO_COMISSAO: formatAmount(min),
      VALOR_MAXIMO_COMISSAO: formatAmount(bonus),
    });
    await safeSend(sock, jid, { text: invalidBody, footer: config.storeName });
    return;
  }

  clearConvertTimer(jid);
  await processConversion(sock, jid, amount);
}

// ----------------------------------------------------------------------------
// PROCESSAMENTO DE BOTÕES
// ----------------------------------------------------------------------------

async function handleButton(sock, msg, buttonId) {
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid) return false;

  if (buttonId === M5_IDS.BTN_CONVERT) {
    await openCommissionConversion(sock, jid);
    return true;
  }
  if (buttonId === M5_IDS.BTN_CANCEL_CONVERT) {
    await handleConvertCancel(sock, jid);
    return true;
  }
  if (buttonId === M5_IDS.BTN_BACK_MENU) {
    await sendMainMenu(sock, jid);
    return true;
  }
  if (buttonId === M5_IDS.BTN_GO_ACCOUNT) {
    const ok = await goToAccount(sock, jid);
    if (!ok) await sendMainMenu(sock, jid);
    return true;
  }
  if (buttonId === M5_IDS.MSG_AREA) {
    await openArea(sock, jid);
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
  console.log('[M5] Módulo 5 inicializado.');
}

async function onMessage(sock, msg) {
  if (!msg?.key?.remoteJid) return false;
  const jid = normalizeJid(msg.key.remoteJid);
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return false;
  if (msg.key.fromMe) return false;

  // 1. Botões
  const buttonId = extractButtonId(msg);
  if (buttonId) {
    const handled = await handleButton(sock, msg, buttonId);
    if (handled) return true;
  }

  // 2. Estado de conversão pendente (consome texto)
  let state;
  try { state = await getState(jid); } catch { state = null; }
  if (state && state.module === 'm5' && state.state === 'awaiting_commission_amount') {
    await handleConvertText(sock, msg);
    return true;
  }

  // 3. Aplicação de código de indicação (qualquer mensagem)
  const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim();
  if (text && extractReferralCode(text)) {
    await applyReferralCode(sock, jid, text);
    return true;
  }

  // 4. Tentar aplicar indicação pendente (usuário já liberado)
  try { await tryApplyPendingReferral(sock, jid); } catch { /* ignore */ }

  return false;
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  M5_IDS,
  M5_DEFAULT_CONFIG,
  bindM1,
  init,
  onMessage,
  loadConfig,
  invalidateConfigCache,
  openArea,
  openCommissionConversion,
  generateCommission,
  applyReferralCode,
  tryApplyPendingReferral,
  sendMainMenu,
  buildReferralCode,
  buildReferralLink,
  extractReferralCode,
  formatAmount,
  parseAmount,
  clearConvertTimer,
};

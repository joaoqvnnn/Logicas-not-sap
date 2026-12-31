'use strict';

// ============================================================================
// MÓDULO 3 — PAINEL ADMINISTRADOR — EDITOR COMPLETO DE MENSAGENS
// Dependências: pg (mesmo DATABASE_URL), crypto (nativo)
// Integração: admin_01.js (permissões, estado, log)
//             membro_01.js .. membro_08.js (M#_DEFAULT_CONFIG / invalidateConfigCache)
// ============================================================================

const { Pool } = require('pg');
const crypto = require('crypto');
const admin01 = require('./admin_01');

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
    CREATE TABLE IF NOT EXISTS admin_3_history (
      id SERIAL PRIMARY KEY,
      telegram_id BIGINT,
      admin_name TEXT,
      module_num INTEGER,
      message_id TEXT,
      field_name TEXT,
      old_value TEXT,
      new_value TEXT,
      operation TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a3_hist_created ON admin_3_history(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_a3_hist_msg ON admin_3_history(module_num, message_id, field_name);
    CREATE INDEX IF NOT EXISTS idx_a3_hist_tg ON admin_3_history(telegram_id);

    CREATE TABLE IF NOT EXISTS admin_3_schedules (
      id TEXT PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      admin_name TEXT,
      module_num INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      field_name TEXT NOT NULL,
      new_value TEXT NOT NULL,
      scheduled_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      executed_at TIMESTAMPTZ,
      error TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_a3_scheds_status ON admin_3_schedules(status, scheduled_at);
  `);
}

// ----------------------------------------------------------------------------
// IDENTIFICADORES DE CALLBACK
// ----------------------------------------------------------------------------

const A3_IDS = {
  MENU: 'adm_3',
  MODULE_PREFIX: 'a3_m',
  EDIT_PREFIX: 'a3e_',
  RESTORE_PREFIX: 'a3r_',
  SCHEDULE_PREFIX: 'a3s_',
  CONFIRM: 'a3_ok',
  CANCEL: 'a3_no',
  CONFIRM_RESTORE: 'a3_rok',
  CANCEL_RESTORE: 'a3_rno',
  CONFIRM_SCHEDULE: 'a3_sok',
  CANCEL_SCHEDULE: 'a3_sno',
  HISTORY: 'a3_hist',
  SCHEDULES: 'a3_scheds',
  CANCEL_SCHED_PREFIX: 'a3_cs_',
  BACK: 'a3_back',
};

const PERM = 'messages';

// ----------------------------------------------------------------------------
// CATÁLOGO DE MENSAGENS EDITÁVEIS
// ----------------------------------------------------------------------------

const MODULE_NAMES = {
  1: 'Módulo 1 — Acesso e Menu',
  2: 'Módulo 2 — PIX e Recargas',
  3: 'Módulo 3 — Produtos e Compras',
  4: 'Módulo 4 — Minha Conta',
  5: 'Módulo 5 — Associados',
  6: 'Módulo 6 — Suporte',
  7: 'Módulo 7 — Avisos de Estoque',
  8: 'Módulo 8 — Notificações no Canal',
};

const MODULE_MESSAGES = {
  1: [
    {
      messageId: 'm1_msg_access_restricted',
      name: 'Acesso Restrito',
      fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }],
    },
    {
      messageId: 'm1_msg_verify_pending',
      name: 'Verificação Pendente',
      fields: [
        { field: 'title', label: 'Título' },
        { field: 'body_channel_only_fail', label: 'Só Canal OK' },
        { field: 'body_group_only_fail', label: 'Só Grupo OK' },
        { field: 'body_both_fail', label: 'Ambos Falharam' },
      ],
    },
    {
      messageId: 'm1_msg_verify_tech_limit',
      name: 'Verificação Indisponível',
      fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }],
    },
    {
      messageId: 'm1_msg_welcome',
      name: 'Boas-vindas',
      fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }],
    },
    {
      messageId: 'm1_msg_main_menu',
      name: 'Menu Principal',
      fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }],
    },
  ],
  2: [
    { messageId: 'm2_msg_menu_pix', name: 'Menu PIX', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_generating', name: 'Gerando Pagamento', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_payment_success', name: 'Pagamento Gerado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_payment_image', name: 'Cobrança PIX (texto do QR)', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_payment_copy', name: 'Código PIX para Copiar', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_payment_pending', name: 'Pagamento Pendente', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_custom_amount', name: 'Digitar Valor', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_invalid_amount', name: 'Valor Inválido', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_cancelled', name: 'Cancelado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_reminder', name: 'Lembrete PIX', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_expired', name: 'Pagamento Expirado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm2_msg_pix_api_error', name: 'Erro API PIX', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
  3: [
    { messageId: 'm3_msg_services_entry', name: 'Entrada Assinaturas', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_catalog', name: 'Catálogo', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_product_details', name: 'Detalhes do Produto', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_purchase_confirm', name: 'Confirmação de Compra', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_purchase_cancelled', name: 'Compra Cancelada', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_insufficient_balance', name: 'Saldo Insuficiente', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_out_of_stock', name: 'Produto Esgotado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_purchase_success', name: 'Compra Realizada', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_no_products', name: 'Sem Produtos', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_credentials_code_prompt', name: 'Prompt de Código', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_code_wrong_2', name: 'Código Errado (2 tentativas)', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_code_wrong_1', name: 'Código Errado (1 tentativa)', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_code_wrong_0', name: 'Código Errado (sem tentativas)', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_code_expired', name: 'Código Expirado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm3_msg_code_success', name: 'Código Validado', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
  4: [
    { messageId: 'm4_msg_account', name: 'Minha Conta', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm4_msg_pdf_caption', name: 'Legenda do PDF', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm4_msg_bonus_prompt', name: 'Prompt de Bônus', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm4_msg_bonus_cancelled', name: 'Bônus Cancelado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm4_msg_bonus_invalid', name: 'Bônus Inválido', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm4_msg_bonus_success', name: 'Bônus Resgatado', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
  5: [
    { messageId: 'm5_msg_area', name: 'Área de Associados', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_applied', name: 'Código Aplicado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_applied_pending', name: 'Código Aplicado (Pendente)', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_duplicate', name: 'Código Duplicado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_invalid', name: 'Código Inválido', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_self', name: 'Código Próprio', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_code_not_found', name: 'Indicador Não Encontrado', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_commission_notify', name: 'Notificação de Comissão', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_no_commission', name: 'Sem Comissão', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_convert_prompt', name: 'Prompt Conversão', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_convert_cancelled', name: 'Conversão Cancelada', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_convert_invalid', name: 'Conversão Inválida', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm5_msg_convert_success', name: 'Comissão Convertida', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
  6: [
    { messageId: 'm6_msg_support_center', name: 'Central de Atendimento', fields: [{ field: 'title', label: 'Título' }, { field: 'body', label: 'Corpo' }] },
  ],
  7: [
    { messageId: 'm7_msg_central_return', name: 'Retorno Central', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm7_msg_prefs_activated', name: 'Preferências Ativadas', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm7_msg_prefs_deactivated', name: 'Preferências Desativadas', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm7_msg_restock_notify', name: 'Notificação de Reposição', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
  8: [
    { messageId: 'm8_msg_restock_notify', name: 'Notificação de Abastecimento', fields: [{ field: 'body', label: 'Corpo' }] },
    { messageId: 'm8_msg_purchase_notify', name: 'Notificação de Compra', fields: [{ field: 'body', label: 'Corpo' }] },
  ],
};

// ----------------------------------------------------------------------------
// UTILITÁRIOS
// ----------------------------------------------------------------------------

function escHtml(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtDate(d) {
  if (!d) return '-';
  try {
    return new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return String(d);
  }
}

function truncate(s, max = 500) {
  if (!s) return '';
  const str = String(s);
  if (str.length <= max) return str;
  return str.substring(0, max) + '…';
}

function extractVars(text) {
  if (!text) return [];
  const m = String(text).match(/\{[A-Za-z0-9_]+\}/g) || [];
  return [...new Set(m.map((x) => x.toUpperCase()))].sort();
}

function encodeFieldKey(moduleNum, messageId, fieldName) {
  return `${moduleNum}|${messageId}|${fieldName}`;
}

function decodeFieldKey(key) {
  const parts = String(key).split('|');
  if (parts.length !== 3) return null;
  const [m, mid, fn] = parts;
  const moduleNum = parseInt(m, 10);
  if (!Number.isFinite(moduleNum) || moduleNum < 1 || moduleNum > 8) return null;
  return { moduleNum, messageId: mid, fieldName: fn };
}

function getConfigTableInfo(moduleNum) {
  if (moduleNum === 1) return { table: 'module_configs', key: 'm1_messages' };
  return { table: `m${moduleNum}_configs`, key: 'messages' };
}

let _defaultCfgCache = {};
function getModuleDefaultConfig(moduleNum) {
  if (_defaultCfgCache[moduleNum]) return _defaultCfgCache[moduleNum];
  try {
    const mod = require(`./membro_0${moduleNum}`);
    const cfg = mod[`M${moduleNum}_DEFAULT_CONFIG`] || null;
    _defaultCfgCache[moduleNum] = cfg;
    return cfg;
  } catch (err) {
    console.error(`[ADMIN3] Erro ao carregar membro_0${moduleNum}:`, err.message);
    return null;
  }
}

function invalidateModuleCache(moduleNum) {
  try {
    const mod = require(`./membro_0${moduleNum}`);
    if (typeof mod.invalidateConfigCache === 'function') {
      mod.invalidateConfigCache();
    }
  } catch (err) {
    console.warn(`[ADMIN3] Falha ao invalidar cache do módulo ${moduleNum}:`, err.message);
  }
}

// ----------------------------------------------------------------------------
// CONFIG OPERATIONS
// ----------------------------------------------------------------------------

async function ensureConfigTable(moduleNum) {
  const { table } = getConfigTableInfo(moduleNum);
  const db = getPool();
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${table} (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

async function getOverrides(moduleNum) {
  const { table, key } = getConfigTableInfo(moduleNum);
  const db = getPool();
  try {
    const res = await db.query(`SELECT value FROM ${table} WHERE key = $1`, [key]);
    return res.

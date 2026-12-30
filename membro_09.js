'use strict';

/**
 * ============================================================================
 * MÓDULO 9 — BANCO DE DADOS E PERSISTÊNCIA
 * ============================================================================
 *
 * ▸ COMO SE CONECTA AOS MÓDULOS 1 A 8
 *
 *   Todos os módulos (M1–M8) já utilizam PostgreSQL apontando para a mesma
 *   DATABASE_URL. Portanto, desde o início, compartilham o MESMO banco físico.
 *   O que cada módulo faz é abrir seu próprio Pool (classe `pg.Pool`) e chamar
 *   seu próprio initSchema(). Este módulo M9 NÃO reescreve os módulos 1-8;
 *   ele consolida e centraliza:
 *
 *   1. POOL ÚNICO (db_central.js)
 *      → expõe `getPool()`, `query()`, `transaction()` reutilizáveis
 *      → M9 usa esse pool
 *      → M1-M8 podem OPTAR por usá-lo (mudança de 1 linha em cada, opcional):
 *
 *          // antes:
 *          function getPool() {
 *            if (!_pool) _pool = new Pool({ connectionString: ..., ssl: ... });
 *            return _pool;
 *          }
 *          // depois:
 *          function getPool() { return require('./db_central').getPool(); }
 *
 *      → sem essa mudança, M1-M8 continuam funcionando sem qualquer alteração
 *        (mesmo banco, pools distintos)
 *
 *   2. SCHEMA CONSOLIDADO (db_central.initAll)
 *      → cria/atualiza TODAS as tabelas e colunas usadas por M1-M8 + M9
 *      → chamada idempotente: CREATE TABLE IF NOT EXISTS + ALTER ... IF NOT EXISTS
 *      → executada em `membro_09.init()` no bootstrap
 *      → após M9.init(), cada M1-M8.init() vira no-op (tabelas já existem)
 *      → pode ser executada em qualquer ordem junto com os módulos 1-8
 *
 *   3. COMPATIBILIDADE
 *      → M9 NÃO altera assinatura, tabela ou campo usado por M1-M8
 *      → M9 NÃO duplica funções de M1-M8
 *      → M9 apenas ADICIONA a tabela `financial_history` (nova) e helpers
 *        financeiros centralizados que M1-M8 podem futuramente chamar
 *
 *   4. HISTÓRICO FINANCEIRO UNIFICADO
 *      → M1-M8 registram eventos em suas próprias tabelas (m2_payments,
 *        m3_purchases, m4_bonus_conversions, m5_conversions, m5_commissions)
 *      → M9 fornece `recordFinancialEntry()` e `backfillFinancialHistory()`
 *      → backfill roda uma única vez em `init()` para popular o histórico a
 *        partir dos registros existentes, sem alterar M1-M8
 *      → módulos futuros (painel admin) podem chamar `recordFinancialEntry()`
 *        para atualização em tempo real
 *
 *   5. ORDEM DE BOOT RECOMENDADA
 *
 *        await require('./membro_09').init();   // cria tudo + backfill
 *        await require('./membro_01').init();   // no-op
 *        await require('./membro_02').init();   // no-op
 *        ...
 *        await require('./membro_08').init();   // no-op
 *
 *      Ou (alternativa) — boot "modular":
 *        await require('./membro_01').init();
 *        ...
 *        await require('./membro_08').init();
 *        await require('./membro_09').init();   // consolida + backfill
 *
 *      Ambas funcionam. A primeira é preferível em deploy novo.
 *
 *   6. SAÚDE DO BANCO
 *      → `membro_09.healthcheck()` verifica tabelas e colunas críticas
 *      → útil em /health endpoints e diagnósticos
 *
 * ▸ VARIÁVEIS DE AMBIENTE
 *   DATABASE_URL, DATABASE_SSL,
 *   DB_POOL_MAX, DB_IDLE_TIMEOUT, DB_CONN_TIMEOUT
 *
 * ============================================================================
 */

const crypto = require('crypto');
const dbCentral = require('./db_central');

// ----------------------------------------------------------------------------
// HELPERS INTERNOS
// ----------------------------------------------------------------------------

function generateFHId(prefix = 'fh') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function deterministicFHId(referenceType, referenceId) {
  return `fh_${referenceType}_${referenceId}`;
}

// ----------------------------------------------------------------------------
// INIT
// ----------------------------------------------------------------------------

let _initialized = false;

async function init() {
  if (_initialized) return;
  await dbCentral.initAll();
  try {
    await backfillFinancialHistory({ silent: true });
  } catch (err) {
    console.warn('[M9] Backfill do histórico financeiro falhou:', err.message);
  }
  _initialized = true;
  console.log('[M9] Módulo 9 inicializado — schema consolidado e persistência validados.');
}

// ----------------------------------------------------------------------------
// HEALTHCHECK
// ----------------------------------------------------------------------------

async function healthcheck() {
  const db = dbCentral.getPool();
  const issues = [];

  try {
    await db.query('SELECT 1');
  } catch (err) {
    return {
      ok: false,
      issues: [`Falha na conexão com o banco: ${err.message}`],
      tablesExpected: dbCentral.REQUIRED_TABLES.length,
      tablesFound: 0,
      columnsChecked: 0,
    };
  }

  const tablesRes = await db.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
  );
  const existingTables = new Set(tablesRes.rows.map((r) => r.tablename));

  for (const t of dbCentral.REQUIRED_TABLES) {
    if (!existingTables.has(t)) {
      issues.push(`Tabela ausente: ${t}`);
    }
  }

  let columnsChecked = 0;
  for (const [table, cols] of Object.entries(dbCentral.REQUIRED_COLUMNS)) {
    if (!existingTables.has(table)) continue;
    const colRes = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = $1 AND table_schema = 'public'`,
      [table]
    );
    const existingCols = new Set(colRes.rows.map((r) => r.column_name));
    for (const c of cols) {
      columnsChecked += 1;
      if (!existingCols.has(c)) {
        issues.push(`Coluna ausente: ${table}.${c}`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    tablesExpected: dbCentral.REQUIRED_TABLES.length,
    tablesFound: dbCentral.REQUIRED_TABLES.filter((t) => existingTables.has(t)).length,
    columnsChecked,
  };
}

// ----------------------------------------------------------------------------
// HISTÓRICO FINANCEIRO — REGISTRO
// ----------------------------------------------------------------------------

/**
 * Registra uma movimentação financeira no histórico unificado.
 * Idempotente quando referenceType + referenceId são fornecidos: a chave
 * primária do registro é determinística, evitando duplicidade.
 */
async function recordFinancialEntry(entry, externalClient = null) {
  const {
    jid,
    operationType,
    amount,
    balanceBefore = null,
    balanceAfter = null,
    bonusBefore = null,
    bonusAfter = null,
    referenceId = null,
    referenceType = null,
    description = null,
    metadata = null,
    createdAt = null,
  } = entry || {};

  if (!jid || !operationType || amount === undefined || amount === null) {
    throw new Error('recordFinancialEntry: jid, operationType e amount são obrigatórios');
  }

  const id = (referenceType && referenceId)
    ? deterministicFHId(referenceType, referenceId)
    : generateFHId();

  const sql = `
    INSERT INTO financial_history
      (id, jid, operation_type, amount,
       balance_before, balance_after, bonus_before, bonus_after,
       reference_id, reference_type, description, metadata, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb, COALESCE($13, NOW()))
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `;
  const params = [
    id, jid, operationType, Number(amount),
    balanceBefore, balanceAfter, bonusBefore, bonusAfter,
    referenceId, referenceType, description,
    metadata ? JSON.stringify(metadata) : '{}',
    createdAt,
  ];

  if (externalClient) {
    const r = await externalClient.query(sql, params);
    return r.rows[0] || { id, duplicate: true };
  }
  const r = await dbCentral.query(sql, params);
  return r.rows[0] || { id, duplicate: true };
}

// ----------------------------------------------------------------------------
// HISTÓRICO FINANCEIRO — CONSULTA
// ----------------------------------------------------------------------------

async function getFinancialHistory(jid, { limit = 50, offset = 0, type = null } = {}) {
  const params = [String(jid)];
  let where = 'WHERE jid = $1';
  if (type) {
    params.push(String(type));
    where += ` AND operation_type = $${params.length}`;
  }
  params.push(limit);
  params.push(offset);
  const sql = `
    SELECT id, jid, operation_type, amount,
           balance_before, balance_after, bonus_before, bonus_after,
           reference_id, reference_type, description, metadata, created_at
    FROM financial_history
    ${where}
    ORDER BY created_at DESC
    LIMIT $${params.length - 1} OFFSET $${params.length}
  `;
  const res = await dbCentral.query(sql, params);
  return res.rows;
}

// ----------------------------------------------------------------------------
// BACKFILL DO HISTÓRICO FINANCEIRO
// ----------------------------------------------------------------------------

async function backfillFinancialHistory({ silent = false } = {}) {
  const db = dbCentral.getPool();

  const existing = await db.query(`SELECT COUNT(*)::int AS c FROM financial_history`);
  if (existing.rows[0].c > 0) {
    if (!silent) {
      console.log(`[M9] Backfill ignorado — ${existing.rows[0].c} entradas já existem.`);
    }
    return { skipped: true, existing: existing.rows[0].c };
  }

  const results = {
    topups: 0,
    purchases: 0,
    bonus_conversions: 0,
    commission_conversions: 0,
    commissions: 0,
  };

  // 1. Pagamentos PIX confirmados
  try {
    const r = await db.query(`
      INSERT INTO financial_history
        (id, jid, operation_type, amount, reference_id, reference_type,
         description, created_at)
      SELECT
        'fh_m2_payment_' || id,
        jid,
        'topup_paid',
        amount,
        id,
        'm2_payment',
        'Pagamento PIX confirmado' || COALESCE(' — ' || product_name, ''),
        COALESCE(paid_at, created_at)
      FROM m2_payments
      WHERE status = 'paid'
      ON CONFLICT (id) DO NOTHING
    `);
    results.topups = r.rowCount || 0;
  } catch (err) {
    console.warn('[M9] Backfill topups falhou:', err.message);
  }

  // 2. Compras
  try {
    const r = await db.query(`
      INSERT INTO financial_history
        (id, jid, operation_type, amount, reference_id, reference_type,
         description, created_at)
      SELECT
        'fh_m3_purchase_' || id,
        jid,
        'purchase',
        -price_paid,
        id,
        'm3_purchase',
        'Compra: ' || product_name,
        created_at
      FROM m3_purchases
      WHERE status IN ('processing', 'completed', 'delivered')
      ON CONFLICT (id) DO NOTHING
    `);
    results.purchases = r.rowCount || 0;
  } catch (err) {
    console.warn('[M9] Backfill purchases falhou:', err.message);
  }

  // 3. Conversões de bônus
  try {
    const r = await db.query(`
      INSERT INTO financial_history
        (id, jid, operation_type, amount, reference_id, reference_type,
         description, created_at)
      SELECT
        'fh_m4_bonus_' || id,
        jid,
        'bonus_conversion',
        amount,
        id,
        'm4_bonus_conversion',
        'Resgate de bônus',
        converted_at
      FROM m4_bonus_conversions
      ON CONFLICT (id) DO NOTHING
    `);
    results.bonus_conversions = r.rowCount || 0;
  } catch (err) {
    console.warn('[M9] Backfill bonus_conversions falhou:', err.message);
  }

  // 4. Conversões de comissão
  try {
    const r = await db.query(`
      INSERT INTO financial_history
        (id, jid, operation_type, amount, reference_id, reference_type,
         description, created_at)
      SELECT
        'fh_m5_conv_' || id,
        jid,
        'commission_conversion',
        amount,
        id,
        'm5_conversion',
        'Conversão de comissão',
        converted_at
      FROM m5_conversions
      ON CONFLICT (id) DO NOTHING
    `);
    results.commission_conversions = r.rowCount || 0;
  } catch (err) {
    console.warn('[M9] Backfill commission_conversions falhou:', err.message);
  }

  // 5. Comissões geradas
  try {
    const r = await db.query(`
      INSERT INTO financial_history
        (id, jid, operation_type, amount, reference_id, reference_type,
         description, created_at)
      SELECT
        'fh_m5_comm_' || id,
        indicador_jid,
        'commission_earned',
        amount,
        id,
        'm5_commission',
        'Comissão de indicação — ' || operation_type,
        created_at
      FROM m5_commissions
      ON CONFLICT (id) DO NOTHING
    `);
    results.commissions = r.rowCount || 0;
  } catch (err) {
    console.warn('[M9] Backfill commissions falhou:', err.message);
  }

  if (!silent) {
    console.log('[M9] Backfill concluído:', results);
  }
  return { backfilled: true, results };
}

// ----------------------------------------------------------------------------
// HELPERS FINANCEIROS ATÔMICOS (para uso futuro / painel admin)
// ----------------------------------------------------------------------------

async function creditBalance(jid, amount, opts = {}) {
  return dbCentral.transaction(async (client) => {
    const u = await client.query(
      'SELECT balance FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (u.rows.length === 0) throw new Error('user_not_found');
    const before = Number(u.rows[0].balance || 0);
    const after = before + Number(amount);
    await client.query(
      'UPDATE users SET balance = $1, updated_at = NOW() WHERE jid = $2',
      [after, jid]
    );
    await recordFinancialEntry({
      jid,
      operationType: opts.operationType || 'credit',
      amount: Number(amount),
      balanceBefore: before,
      balanceAfter: after,
      referenceId: opts.referenceId || null,
      referenceType: opts.referenceType || null,
      description: opts.description || null,
      metadata: opts.metadata || null,
    }, client);
    return { before, after };
  });
}

async function debitBalance(jid, amount, opts = {}) {
  return dbCentral.transaction(async (client) => {
    const u = await client.query(
      'SELECT balance FROM users WHERE jid = $1 FOR UPDATE',
      [jid]
    );
    if (u.rows.length === 0) throw new Error('user_not_found');
    const before = Number(u.rows[0].balance || 0);
    if (before < Number(amount)) throw new Error('insufficient_balance');
    const after = before - Number(amount);
    await client.query(
      'UPDATE users SET balance = $1, updated_at = NOW() WHERE jid = $2',
      [after, jid]
    );
    await recordFinancialEntry({
      jid,
      operationType: opts.operationType || 'debit',
      amount: -Number(amount),
      balanceBefore: before,
      balanceAfter: after,
      referenceId: opts.referenceId || null,
      referenceType: opts.referenceType || null,
      description: opts.description || null,
      metadata: opts.metadata || null,
    }, client);
    return { before, after };
  });
}

// ----------------------------------------------------------------------------
// HELPERS DE LEITURA
// ----------------------------------------------------------------------------

async function getUserSummary(jid) {
  const res = await dbCentral.query(
    `SELECT jid, push_name, access_granted, balance, bonus_balance,
            role, referrer, commission_percent, created_at
     FROM users WHERE jid = $1`,
    [String(jid).replace(/:\d+@/, '@')]
  );
  if (res.rows.length === 0) return null;
  const u = res.rows[0];
  return {
    ...u,
    balance: Number(u.balance || 0),
    bonus_balance: Number(u.bonus_balance || 0),
    commission_percent: Number(u.commission_percent || 0),
  };
}

async function getProductSummary(productId) {
  const res = await dbCentral.query(
    `SELECT id, name, price, stock, active, visible, emoji, validity_date,
            activation_url
     FROM m3_products WHERE id = $1`,
    [productId]
  );
  if (res.rows.length === 0) return null;
  const p = res.rows[0];
  return { ...p, price: Number(p.price || 0), stock: Number(p.stock || 0) };
}

// ----------------------------------------------------------------------------
// ENTRADA PÚBLICA DE MENSAGENS — M9 não processa mensagens
// ----------------------------------------------------------------------------

async function onMessage() {
  return false;
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  // ciclo de vida
  init,
  onMessage,
  healthcheck,

  // histórico financeiro
  recordFinancialEntry,
  getFinancialHistory,
  backfillFinancialHistory,

  // helpers financeiros atômicos
  creditBalance,
  debitBalance,

  // helpers de leitura
  getUserSummary,
  getProductSummary,

  // acesso direto ao pool/transação (reutilizável por qualquer módulo)
  getPool: dbCentral.getPool,
  query: dbCentral.query,
  transaction: dbCentral.transaction,
  closeDb: dbCentral.close,

  // catálogo de estruturas
  REQUIRED_TABLES: dbCentral.REQUIRED_TABLES,
  REQUIRED_COLUMNS: dbCentral.REQUIRED_COLUMNS,
};

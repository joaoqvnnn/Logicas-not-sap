'use strict';

/**
 * ============================================================================
 * MÓDULO 10 — INTEGRAÇÃO GERAL DO BOT WHATSAPP
 * ============================================================================
 *
 * Conecta os módulos 1 a 9 (membro_01.js .. membro_09.js + db_central.js)
 * em um sistema único, compartilhando banco, carteira, usuários, produtos,
 * estados e callbacks de eventos.
 *
 * ─── ORDEM DE BOOT RECOMENDADA ───────────────────────────────────────────
 *
 *   const integ = require('./integracao');
 *   await integ.init({ sock: baileysSock });   // inicializa tudo
 *
 *   sock.ev.on('messages.upsert', ({ messages }) => {
 *     for (const msg of messages) integ.handleIncomingMessage(sock, msg);
 *   });
 *
 *   // Webhook do PIX (Render/Express):
 *   app.post('/webhook/pix', integ.handleWebhook);
 *
 *   // Ao atualizar estoque (será chamado pelo Módulo 12 — Painel Admin):
 *   await integ.notifyProductRestock(sock, { productId, restockAt, validityDate });
 *
 * ─── O QUE ESTE ARQUIVO FAZ ──────────────────────────────────────────────
 *
 *   1. Vincula Módulo 1 (bindM1) a todos os módulos que precisam dele.
 *   2. Vincula Módulo 2 ao Módulo 3 (bindM2).
 *   3. Registra o callback de entrega do Módulo 3 (setDeliveryCallback)
 *      → ao concluir compra: gera comissão (M5) + publica no canal (M8).
 *   4. Registra o router do Módulo 1 (setRouter) → delegação de botões do
 *      menu principal e de estados não-m1.
 *   5. Roteia mensagens recebidas por prefixo de botão e por estado.
 *   6. Inicia jobs periódicos (lembretes PIX, expiração PIX, retry de canal).
 *   7. Deduplicação de mensagens por (remoteJid | id).
 *
 *   Nenhuma mensagem, botão, texto ou fluxo dos módulos 1–9 é alterado.
 * ============================================================================
 */

const M1 = require('./membro_01');
const M2 = require('./membro_02');
const M3 = require('./membro_03');
const M4 = require('./membro_04');
const M5 = require('./membro_05');
const M6 = require('./membro_06');
const M7 = require('./membro_07');
const M8 = require('./membro_08');
const M9 = require('./membro_09');

// ----------------------------------------------------------------------------
// ESTADO GLOBAL
// ----------------------------------------------------------------------------

let _sock = null;
let _initialized = false;
let _reminderInterval = null;
let _expiryInterval = null;
let _retryInterval = null;

function setSock(sock) { _sock = sock; }
function getSock() { return _sock; }

// ----------------------------------------------------------------------------
// DEDUPLICAÇÃO DE MENSAGENS
// ----------------------------------------------------------------------------

const _seen = new Set();
function isDuplicate(msg) {
  if (!msg?.key) return true;
  const key = `${msg.key.remoteJid}|${msg.key.id}`;
  if (_seen.has(key)) return true;
  _seen.add(key);
  if (_seen.size > 10000) {
    const arr = Array.from(_seen);
    _seen.clear();
    arr.slice(-5000).forEach((k) => _seen.add(k));
  }
  return false;
}

// ----------------------------------------------------------------------------
// EXTRAÇÃO DE IDENTIFICADORES DE INTERAÇÃO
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
    } catch {
      return null;
    }
  }
  return null;
}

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

// ----------------------------------------------------------------------------
// ROUTER DO MÓDULO 1
// Recebe ctx em dois formatos:
//   • { jid, msg, sock, action, target, flowId, buttonId } — clique de botão no menu
//   • { jid, user, state, msg, sock } — delegação por estado (state.module !== 'm1')
// ----------------------------------------------------------------------------

async function routeFromM1(ctx) {
  if (!ctx || typeof ctx !== 'object') return false;

  // 1. Clique em botão do menu principal
  if (ctx.action !== undefined) {
    const { jid, sock, action, target } = ctx;
    if (!jid || !sock) return false;

    if (action === 'goto_module') {
      try {
        if (target === 'module_02_wallet') return await M2.openPixMenu(sock, jid);
        if (target === 'module_03_catalog') return await M3.sendServicesEntry(sock, jid);
        if (target === 'module_08_account') return await M4.openAccount(sock, jid);
        if (target === 'module_09_affiliates') return await M5.openArea(sock, jid);
        if (target === 'module_support') return await M6.openSupportCenter(sock, jid);
      } catch (err) {
        console.error(`[INTEG] Erro ao delegar ${target}:`, err.message);
      }
      return false;
    }

    if (action === 'open_flow') {
      try {
        return await M7.openStockFlowViaMessage(sock, jid);
      } catch (err) {
        console.error('[INTEG] Erro ao abrir Flow de estoque:', err.message);
        return false;
      }
    }

    return false;
  }

  // 2. Delegação por estado
  if (ctx.state) {
    const { jid, msg, sock, state } = ctx;
    if (!sock) return false;
    try {
      if (state.module === 'm2') return await M2.onMessage(sock, msg);
      if (state.module === 'm3') return await M3.onMessage(sock, msg);
      if (state.module === 'm4') return await M4.onMessage(sock, msg);
      if (state.module === 'm5') return await M5.onMessage(sock, msg);
      if (state.module === 'm6') return await M6.onMessage(sock, msg);
      if (state.module === 'm7') return await M7.onMessage(sock, msg);
      if (state.module === 'm8') return await M8.onMessage(sock, msg);
    } catch (err) {
      console.error('[INTEG] Erro na delegação por estado:', err.message);
    }
    return false;
  }

  return false;
}

// ----------------------------------------------------------------------------
// CALLBACK DE COMPRA CONCLUÍDA (registrado no Módulo 3)
// ----------------------------------------------------------------------------

async function onPurchaseCompleted({ purchaseId, jid, productId, product }) {
  const sock = _sock;
  if (!sock) {
    console.warn('[INTEG] onPurchaseCompleted: sock indisponível.');
    return;
  }
  if (!purchaseId || !jid || !product) return;

  // 1. Gerar comissão de indicação (M5)
  try {
    await M5.generateCommission(sock, {
      indicadoJid: jid,
      operationType: `Compra - ${product.name}`,
      operationId: `purchase_${purchaseId}`,
      saleAmount: product.price,
    });
  } catch (err) {
    console.error('[INTEG] Erro ao gerar comissão:', err.message);
  }

  // 2. Publicar compra no canal (M8)
  try {
    await M8.notifyPurchase(sock, { purchaseId });
  } catch (err) {
    console.error('[INTEG] Erro ao publicar compra no canal:', err.message);
  }
}

// ----------------------------------------------------------------------------
// HANDLER PRINCIPAL DE MENSAGENS
// ----------------------------------------------------------------------------

async function handleIncomingMessage(sock, msg) {
  if (!msg?.key?.remoteJid) return;
  if (msg.key.fromMe) return;

  _sock = sock;

  if (isDuplicate(msg)) return;

  const jid = M1.normalizeJid(msg.key.remoteJid);
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return;

  try {
    // ─── 1. CLIQUE DE BOTÃO ────────────────────────────────────────────
    const buttonId = extractButtonId(msg);
    if (buttonId) {
      // 1.1 Verificar acesso (exceto botão de verificação do M1)
      if (buttonId !== M1.M1_IDS.BTN_VERIFY) {
        let user = null;
        try { user = await M1.getUser(jid); } catch { /* ignore */ }
        if (!user || !user.access_granted) {
          return await M1.onMessage(sock, msg);
        }
      }

      // 1.2 Rotear por prefixo
      if (buttonId.startsWith('m2_')) return await M2.onMessage(sock, msg);
      if (buttonId.startsWith('m3_')) return await M3.onMessage(sock, msg);
      if (buttonId.startsWith('m4_')) return await M4.onMessage(sock, msg);
      if (buttonId.startsWith('m5_')) return await M5.onMessage(sock, msg);
      if (buttonId.startsWith('m6_')) return await M6.onMessage(sock, msg);
      if (buttonId.startsWith('m7_')) return await M7.onMessage(sock, msg);
      if (buttonId === M1.M1_IDS.BTN_STOCK_FLOW) return await M7.onMessage(sock, msg);

      // 1.3 Botões do Módulo 1 (menu, verificação) → M1
      if (buttonId.startsWith('m1_')) return await M1.onMessage(sock, msg);

      // 1.4 Prefixo desconhecido → M1 (fallback seguro)
      return await M1.onMessage(sock, msg);
    }

    // ─── 2. RESPOSTA DE FLOW ───────────────────────────────────────────
    const flowResp = extractFlowResponse(msg);
    if (flowResp) {
      let state = null;
      try { state = await M1.getState(jid); } catch { /* ignore */ }
      if (state && state.module === 'm3') return await M3.onMessage(sock, msg);
      if (state && state.module === 'm7') return await M7.onMessage(sock, msg);
      // Flow sem estado reconhecido → tenta M3 (tem credenciais/código) e depois M7
      // como fallback seguro (ambos retornam false se não reconhecerem)
      const r3 = await M3.onMessage(sock, msg).catch(() => false);
      if (r3) return true;
      return await M7.onMessage(sock, msg).catch(() => false);
    }

    // ─── 3. ROTEAMENTO POR ESTADO (texto) ──────────────────────────────
    let state = null;
    try { state = await M1.getState(jid); } catch { /* ignore */ }

    if (state && state.module && state.module !== 'm1') {
      let handled = false;
      if (state.module === 'm2') handled = await M2.onMessage(sock, msg);
      else if (state.module === 'm3') handled = await M3.onMessage(sock, msg);
      else if (state.module === 'm4') handled = await M4.onMessage(sock, msg);
      else if (state.module === 'm5') handled = await M5.onMessage(sock, msg);
      else if (state.module === 'm6') handled = await M6.onMessage(sock, msg);
      else if (state.module === 'm7') handled = await M7.onMessage(sock, msg);
      else if (state.module === 'm8') handled = await M8.onMessage(sock, msg);
      if (handled) return true;
    }

    // ─── 4. DEFAULT: Módulo 1 ──────────────────────────────────────────
    // (controle de acesso, boas-vindas, menu principal, aplicação de indicação,
    //  comandos de texto genéricos)
    return await M1.onMessage(sock, msg);

  } catch (err) {
    console.error('[INTEG] Erro em handleIncomingMessage:', err.message, err.stack);
  }
}

// ----------------------------------------------------------------------------
// JOBS PERIÓDICOS
// ----------------------------------------------------------------------------

function startBackgroundJobs() {
  if (_reminderInterval) return;

  // Lembretes de PIX não pagos — a cada 2 minutos
  _reminderInterval = setInterval(async () => {
    if (!_sock) return;
    try { await M2.processDueReminders(_sock); }
    catch (err) { console.error('[INTEG] Erro em processDueReminders:', err.message); }
  }, 2 * 60 * 1000);

  // Expiração de PIX — a cada 1 minuto
  _expiryInterval = setInterval(async () => {
    if (!_sock) return;
    try { await M2.processExpiredPayments(_sock); }
    catch (err) { console.error('[INTEG] Erro em processExpiredPayments:', err.message); }
  }, 60 * 1000);

  // Retry de publicações no canal (M8) — a cada 5 minutos
  _retryInterval = setInterval(async () => {
    if (!_sock) return;
    try { await M8.retryFailed(_sock); }
    catch (err) { console.error('[INTEG] Erro em retryFailed:', err.message); }
  }, 5 * 60 * 1000);
}

function stopBackgroundJobs() {
  if (_reminderInterval) { clearInterval(_reminderInterval); _reminderInterval = null; }
  if (_expiryInterval) { clearInterval(_expiryInterval); _expiryInterval = null; }
  if (_retryInterval) { clearInterval(_retryInterval); _retryInterval = null; }
}

// ----------------------------------------------------------------------------
// BOOT / SHUTDOWN
// ----------------------------------------------------------------------------

/**
 * Inicializa o sistema completo.
 * @param {object} opts
 * @param {object} [opts.sock]      Socket Baileys (opcional, pode ser definido depois com setSock)
 * @param {boolean} [opts.startJobs=true] Iniciar jobs periódicos
 */
async function init({ sock = null, startJobs = true } = {}) {
  if (_initialized) return;
  if (sock) _sock = sock;

  // 1. Banco de dados primeiro (cria schema consolidado + backfill)
  await M9.init();

  // 2. Vincular Módulo 1 a todos
  M2.bindM1(M1);
  M3.bindM1(M1);
  M3.bindM2(M2);
  M3.setDeliveryCallback(onPurchaseCompleted);
  M4.bindM1(M1);
  M5.bindM1(M1);
  M6.bindM1(M1);
  M7.bindM1(M1);
  M8.bindM1(M1);

  // 3. Inicializar módulos (idempotente — no-op se M9 já criou tudo)
  await M1.init();
  await M2.init();
  await M3.init();
  await M4.init();
  await M5.init();
  await M6.init();
  await M7.init();
  await M8.init();

  // 4. Registrar router do Módulo 1
  M1.setRouter(routeFromM1);

  // 5. Jobs periódicos
  if (startJobs) startBackgroundJobs();

  _initialized = true;
  console.log('[INTEG] Módulo 10 — integração completa inicializada.');
}

async function shutdown() {
  stopBackgroundJobs();
  try { await M9.closeDb(); } catch (err) { console.error('[INTEG] Erro ao fechar DB:', err.message); }
  _initialized = false;
  _sock = null;
  console.log('[INTEG] Shutdown concluído.');
}

// ----------------------------------------------------------------------------
// APIs PÚBLICAS PARA O MÓDULO 12 (PAINEL ADMIN)
// ----------------------------------------------------------------------------

/**
 * Notifica reposição de estoque:
 *  - M7.notifyRestock  → envia avisos individuais a quem ativou preferência
 *  - M8.notifyRestock  → publica no canal
 */
async function notifyProductRestock(sock, opts = {}) {
  const s = sock || _sock;
  if (!s) {
    console.warn('[INTEG] notifyProductRestock: sock indisponível.');
    return { ok: false, reason: 'no_sock' };
  }
  const result = { ok: true };

  try {
    result.individual = await M7.notifyRestock(s, opts);
  } catch (err) {
    console.error('[INTEG] M7.notifyRestock falhou:', err.message);
    result.individual = { error: err.message };
  }

  try {
    result.channel = await M8.notifyRestock(s, opts);
  } catch (err) {
    console.error('[INTEG] M8.notifyRestock falhou:', err.message);
    result.channel = { error: err.message };
  }

  return result;
}

/**
 * Handler HTTP para o webhook do PIX.
 * Uso: app.post('/webhook/pix', integ.handleWebhook);
 */
async function handleWebhook(req, res) {
  if (!_sock) {
    console.warn('[INTEG] Webhook recebido sem sock ativo.');
    return res.status(503).json({ error: 'socket_not_ready' });
  }
  return await M2.handleWebhook(req, res, _sock);
}

/**
 * Healthcheck consolidado — útil em /health do Render.
 */
async function healthcheck() {
  const dbCheck = await M9.healthcheck();
  return {
    ok: dbCheck.ok && _initialized,
    integration: {
      initialized: _initialized,
      sockReady: !!_sock,
      jobsActive: !!(_reminderInterval || _expiryInterval || _retryInterval),
    },
    database: dbCheck,
  };
}

// ----------------------------------------------------------------------------
// EXPORTS
// ----------------------------------------------------------------------------

module.exports = {
  // ciclo de vida
  init,
  shutdown,

  // roteamento
  handleIncomingMessage,

  // sock
  setSock,
  getSock,

  // APIs para o Painel Admin (Módulo 12)
  notifyProductRestock,
  handleWebhook,

  // diagnóstico
  healthcheck,

  // acesso aos módulos (para casos avançados de extensão)
  modules: { M1, M2, M3, M4, M5, M6, M7, M8, M9 },

  // utilitários
  extractButtonId,
  extractFlowResponse,
};

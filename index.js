'use strict';

/**
 * ============================================================================
 * PONTO DE ENTRADA — BOT WHATSAPP
 * ============================================================================
 *
 * Sequência de boot:
 *   1. dotenv
 *   2. Validação de variáveis essenciais
 *   3. M9.init()              → schema consolidado + backfill
 *   4. M10.init()             → integração de todos os módulos 1–9
 *   5. Express webhook (PIX)  → porta WEBHOOK_PORT
 *   6. Baileys socket         → com pairing code ou sessão salva
 *   7. Eventos → integracao.handleIncomingMessage
 *
 * Não processa mensagens diretamente; delega tudo ao integracao.js.
 * ============================================================================
 */

require('dotenv').config();

const express = require('express');
const integracao = require('./integracao');
const whatsapp = require('./whatsapp');

// ----------------------------------------------------------------------------
// VALIDAÇÃO DE VARIÁVEIS ESSENCIAIS
// ----------------------------------------------------------------------------

function validateEnv() {
  const required = ['DATABASE_URL'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    console.error('[BOOT] ❌ Variáveis obrigatórias ausentes:', missing.join(', '));
    process.exit(1);
  }
  const recommended = ['PIX_PROVIDER', 'PIX_API_KEY', 'PIX_API_URL', 'M3_ENCRYPTION_KEY'];
  const missingRec = recommended.filter((k) => !process.env[k]);
  if (missingRec.length > 0) {
    console.warn('[BOOT] ⚠️  Recomendadas não configuradas:', missingRec.join(', '));
  }
}

// ----------------------------------------------------------------------------
// WEBHOOK EXPRESS (PIX)
// ----------------------------------------------------------------------------

let _httpServer = null;

function startWebhookServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (req, res) => {
    try {
      const h = await integracao.healthcheck();
      res.status(h.ok ? 200 : 503).json(h);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  const webhookPath = process.env.WEBHOOK_PATH || '/webhook/pix';
  app.post(webhookPath, (req, res) => integracao.handleWebhook(req, res));

  const port = parseInt(process.env.WEBHOOK_PORT || '3000', 10);
  _httpServer = app.listen(port, () => {
    console.log(`[BOOT] 🌐 Webhook HTTP ativo na porta ${port} — path ${webhookPath}`);
  });
  return _httpServer;
}

// ----------------------------------------------------------------------------
// BOOT PRINCIPAL
// ----------------------------------------------------------------------------

let _booting = false;

async function main() {
  if (_booting) {
    console.warn('[BOOT] Inicialização já em andamento — ignorando chamada duplicada.');
    return;
  }
  _booting = true;

  console.log('[BOOT] 🚀 Iniciando bot WhatsApp...');
  validateEnv();

  // 1. Inicializar integração (M9 + M1..M8 + callbacks + jobs)
  try {
    await integracao.init({ startJobs: true });
  } catch (err) {
    console.error('[BOOT] ❌ Falha ao inicializar integração:', err.message, err.stack);
    process.exit(1);
  }

  // 2. Subir servidor de webhook
  try {
    startWebhookServer();
  } catch (err) {
    console.error('[BOOT] ❌ Falha ao subir webhook HTTP:', err.message);
    process.exit(1);
  }

  // 3. Conectar ao WhatsApp
  try {
    const sock = await whatsapp.createSocket({
      onMessage: async (s, msg) => {
        await integracao.handleIncomingMessage(s, msg);
      },
      onOpen: (s) => {
        integracao.setSock(s);
        console.log('[BOOT] ✅ Sistema pronto para receber mensagens.');
      },
    });

    // Guardar referência global para uso em callbacks
    integracao.setSock(sock);
  } catch (err) {
    console.error('[BOOT] ❌ Falha ao conectar ao WhatsApp:', err.message, err.stack);
    process.exit(1);
  }
}

// ----------------------------------------------------------------------------
// SHUTDOWN SEGURO
// ----------------------------------------------------------------------------

async function gracefulShutdown(signal) {
  console.log(`[BOOT] Recebido ${signal} — encerrando...`);
  try {
    if (_httpServer) _httpServer.close();
    await integracao.shutdown();
    console.log('[BOOT] Encerrado com sucesso.');
    process.exit(0);
  } catch (err) {
    console.error('[BOOT] Erro no shutdown:', err.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error('[BOOT] ❌ uncaughtException:', err.message, err.stack);
});

process.on('unhandledRejection', (reason) => {
  console.error('[BOOT] ❌ unhandledRejection:', reason);
});

// ----------------------------------------------------------------------------
// START
// ----------------------------------------------------------------------------

main().catch((err) => {
  console.error('[BOOT] ❌ Erro fatal:', err.message, err.stack);
  process.exit(1);
});

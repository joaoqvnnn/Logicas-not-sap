'use strict';

/**
 * ============================================================================
 * WHATSAPP CONNECTION MANAGER — Baileys + Auth State persistido em PostgreSQL
 * ============================================================================
 *
 * - Persiste credenciais/keys em PostgreSQL (Render é ephemeral filesystem).
 * - Suporta código de pareamento (WHATSAPP_NUMBER) quando não há sessão.
 * - Reconexão com backoff exponencial.
 * - Emite eventos para o integracao.js (handleIncomingMessage).
 *
 * Dependências: @whiskeysockets/baileys, pg, pino
 * ============================================================================
 */

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  initAuthCreds,
  BufferJSON,
  proto,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { Pool } = require('pg');

// ----------------------------------------------------------------------------
// AUTH STATE — PostgreSQL
// ----------------------------------------------------------------------------

async function ensureAuthTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_auth (
      session_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (session_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_wa_auth_session ON wa_auth(session_id);
  `);
}

async function usePostgresAuthState(pool, sessionId) {
  await ensureAuthTable(pool);

  // Carregar creds
  const credsRes = await pool.query(
    `SELECT value FROM wa_auth WHERE session_id = $1 AND key = 'creds'`,
    [sessionId]
  );
  let creds;
  if (credsRes.rows.length > 0) {
    creds = JSON.parse(JSON.stringify(credsRes.rows[0].value), BufferJSON.reviver);
  } else {
    creds = initAuthCreds();
  }

  const keys = {
    get: async (type, ids) => {
      const data = {};
      if (!ids || ids.length === 0) return data;
      const dbKeys = ids.map((id) => `key_${type}_${id}`);
      const res = await pool.query(
        `SELECT key, value FROM wa_auth WHERE session_id = $1 AND key = ANY($2::text[])`,
        [sessionId, dbKeys]
      );
      for (const row of res.rows) {
        const id = row.key.slice(`key_${type}_`.length);
        let value = JSON.parse(JSON.stringify(row.value), BufferJSON.reviver);
        if (type === 'app-state-sync-key' && value) {
          try { value = proto.Message.AppStateSyncKeyData.fromObject(value); }
          catch { /* keep raw */ }
        }
        data[id] = value;
      }
      return data;
    },
    set: async (data) => {
      const upserts = [];
      const deletes = [];
      for (const category of Object.keys(data)) {
        for (const id of Object.keys(data[category])) {
          const key = `key_${category}_${id}`;
          const value = data[category][id];
          if (value === null || value === undefined) {
            deletes.push(key);
          } else {
            const serialized = JSON.stringify(value, BufferJSON.replacer);
            upserts.push({ key, value: serialized });
          }
        }
      }
      for (const item of upserts) {
        await pool.query(
          `INSERT INTO wa_auth (session_id, key, value, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT (session_id, key) DO UPDATE SET value = $3::jsonb, updated_at = NOW()`,
          [sessionId, item.key, item.value]
        );
      }
      if (deletes.length > 0) {
        await pool.query(
          `DELETE FROM wa_auth WHERE session_id = $1 AND key = ANY($2::text[])`,
          [sessionId, deletes]
        );
      }
    },
  };

  const saveCreds = async () => {
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wa_auth (session_id, key, value, updated_at)
       VALUES ($1, 'creds', $2::jsonb, NOW())
       ON CONFLICT (session_id, key) DO UPDATE SET value = $2::jsonb, updated_at = NOW()`,
      [sessionId, serialized]
    );
  };

  return {
    state: { creds, keys },
    saveCreds,
  };
}

async function clearSession(pool, sessionId) {
  await pool.query('DELETE FROM wa_auth WHERE session_id = $1', [sessionId]);
  console.log(`[WA] Sessão "${sessionId}" removida do banco.`);
}

// ----------------------------------------------------------------------------
// CONEXÃO
// ----------------------------------------------------------------------------

let _pool = null;
function getPool() {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
      max: parseInt(process.env.DB_POOL_MAX || '20', 10),
    });
  }
  return _pool;
}

/**
 * Cria e conecta um socket Baileys.
 * @param {object} opts
 * @param {function} opts.onMessage  callback(sock, msg) para messages.upsert
 * @param {function} [opts.onOpen]   callback(sock) ao conectar
 */
async function createSocket({ onMessage, onOpen } = {}) {
  const pool = getPool();
  const sessionId = process.env.WHATSAPP_SESSION_ID || 'default';

  const { state, saveCreds } = await usePostgresAuthState(pool, sessionId);
  const { version } = await fetchLatestBaileysVersion();

  const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  // Persistir credenciais a cada atualização
  sock.ev.on('creds.update', saveCreds);

  // Eventos de mensagens
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      try {
        if (onMessage) await onMessage(sock, msg);
      } catch (err) {
        console.error('[WA] Erro no onMessage:', err.message);
      }
    }
  });

  // Pairing code (quando não há sessão e há número configurado)
  if (!sock.authState.creds.registered) {
    const phoneNumber = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
    if (phoneNumber) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(phoneNumber);
          console.log('');
          console.log('═══════════════════════════════════════════════');
          console.log(`  🔑 CÓDIGO DE PAREAMENTO: ${code}`);
          console.log('───────────────────────────────────────────────');
          console.log('  1. Abra o WhatsApp no celular');
          console.log('  2. Dispositivos conectados → Conectar dispositivo');
          console.log('  3. Escolha "Conectar com número de telefone"');
          console.log(`  4. Digite: ${code}`);
          console.log('═══════════════════════════════════════════════');
          console.log('');
        } catch (err) {
          console.error('[WA] Falha ao solicitar pairing code:', err.message);
        }
      }, 3000);
    } else {
      console.warn('[WA] Sem sessão salva e sem WHATSAPP_NUMBER definido — configure a variável ou pareie via QR.');
    }
  }

  // Estado da conexão + reconexão
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      console.log('[WA] ✅ Conectado com sucesso ao WhatsApp.');
      if (onOpen) {
        try { onOpen(sock); } catch (err) { console.error('[WA] onOpen erro:', err.message); }
      }
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || 'desconhecido';
      console.warn(`[WA] Conexão encerrada — status=${statusCode} motivo=${reason}`);

      if (statusCode === DisconnectReason.loggedOut) {
        console.error('[WA] ❌ Sessão encerrada (loggedOut). Removendo credenciais e reiniciando...');
        clearSession(getPool(), sessionId)
          .then(() => process.exit(1))
          .catch(() => process.exit(1));
      } else {
        // Reconexão com backoff
        const delay = 3000;
        console.log(`[WA] Reconectando em ${delay}ms...`);
        setTimeout(() => {
          createSocket({ onMessage, onOpen }).catch((err) => {
            console.error('[WA] Falha na reconexão:', err.message);
            setTimeout(() => process.exit(1), 5000);
          });
        }, delay);
      }
    }
  });

  return sock;
}

module.exports = {
  createSocket,
  usePostgresAuthState,
  clearSession,
  ensureAuthTable,
};

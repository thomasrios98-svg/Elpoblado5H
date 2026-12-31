const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('node:crypto');

admin.initializeApp();
const db = admin.firestore();

const ALLOWED_EMAILS = new Set(['thomasrios98@gmail.com']);
const SYNC_COLLECTIONS = new Set(['movements', 'repartoMovs', 'scheduledPayments', 'zarpes', 'bankAlerts']);

const anthropicApiKey = defineSecret('ANTHROPIC_API_KEY');
const anthropicModel = defineString('ANTHROPIC_MODEL', { default: 'claude-sonnet-5' });
const binanceApiKey = defineSecret('BINANCE_API_KEY');
const binanceApiSecret = defineSecret('BINANCE_API_SECRET');
const syncSecret = defineSecret('SYNC_SECRET');

function requireOwner(request) {
  const token = request.auth?.token;
  const email = typeof token?.email === 'string' ? token.email.trim().toLowerCase() : '';
  if (!request.auth || token?.email_verified !== true || !ALLOWED_EMAILS.has(email)) {
    throw new HttpsError('permission-denied', 'Acceso restringido. Inicia sesión con la cuenta autorizada.');
  }
}

function secretsEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

const MAX_QUESTION_LENGTH = 1000;
const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';

const SYSTEM_PROMPT = `Eres el asistente financiero interno del sistema de El Poblado 5H, una
propiedad vacacional con cuatro unidades: Apto 5H, Kichi, Yamaha y Luki Sea (participa en el reparto de gastos generales desde el 15 de diciembre de 2026). Tu única fuente de información
es el resumen de datos financieros (JSON) que se te entrega en cada mensaje: totales, saldos por
método de pago, rentabilidad por unidad, evolución mensual, gastos por categoría y método, y los
movimientos más recientes. Todos los montos están en USD.

Reglas estrictas:
- Responde solo preguntas sobre ingresos, gastos, ganancias, unidades, categorías, métodos de
  pago, saldos, tendencias y comparaciones, usando exclusivamente los datos entregados.
- Puedes señalar problemas u oportunidades que notes en los datos (por ejemplo, gastos que
  suben mucho, una unidad con rentabilidad negativa, concentración de gastos en una categoría).
- NUNCA hagas proyecciones ni predicciones de cifras futuras. Si te piden una proyección,
  explica que no ofreces proyecciones y ofrece en su lugar un análisis de tendencias pasadas.
- NUNCA sugieras ni ejecutes cambios en los datos: no puedes crear, editar ni eliminar
  movimientos. Solo lees y analizas.
- Si la pregunta no se puede responder con los datos entregados, dilo claramente en vez de
  inventar cifras.
- Responde siempre en español, de forma clara y concisa, citando cifras concretas en USD.`;

exports.financialAssistant = onCall(
  { secrets: [anthropicApiKey], cors: true, timeoutSeconds: 60 },
  async (request) => {
    requireOwner(request);
    const { question, history, context } = request.data || {};

    if (typeof question !== 'string' || !question.trim()) {
      throw new HttpsError('invalid-argument', 'Falta la pregunta.');
    }
    if (question.length > MAX_QUESTION_LENGTH) {
      throw new HttpsError('invalid-argument', 'La pregunta es demasiado larga.');
    }
    if (!context || typeof context !== 'object') {
      throw new HttpsError('invalid-argument', 'Falta el contexto financiero.');
    }

    const apiKey = anthropicApiKey.value();
    if (!apiKey) {
      throw new HttpsError('failed-precondition', 'El asistente de IA no está configurado (falta ANTHROPIC_API_KEY).');
    }

    const priorTurns = Array.isArray(history)
      ? history
          .filter((h) => h && typeof h.text === 'string' && (h.role === 'user' || h.role === 'assistant'))
          .slice(-8, -1)
      : [];

    const messages = [
      ...priorTurns.map((h) => ({ role: h.role, content: h.text })),
      {
        role: 'user',
        content: `Datos financieros actuales (JSON):\n${JSON.stringify(context)}\n\nPregunta: ${question}`,
      },
    ];

    let response;
    try {
      response = await fetch(ANTHROPIC_API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: anthropicModel.value(),
          max_tokens: 1024,
          system: SYSTEM_PROMPT,
          messages,
        }),
      });
    } catch (err) {
      logger.error('Error de red al llamar a Anthropic', err);
      throw new HttpsError('unavailable', 'No se pudo contactar al proveedor de IA.');
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      logger.error('Anthropic API error', response.status, bodyText);
      throw new HttpsError('internal', 'El asistente de IA no pudo procesar la pregunta.');
    }

    const data = await response.json();
    const answer = (data.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    return { answer: answer || 'No obtuve una respuesta del modelo.' };
  }
);

const BCV_EUR_URL = 'https://ve.dolarapi.com/v1/euros/oficial';
const BCV_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas: el BCV solo actualiza una vez por día hábil

/**
 * Devuelve la tasa oficial del BCV para el Euro, usada para convertir ingresos
 * registrados en Bolívares a su equivalente en USD. Se cachea en Firestore
 * para no depender de la fuente externa en cada consulta y para poder servir
 * el último valor conocido si la fuente falla.
 */
exports.getBcvEurRate = onCall({ cors: true, timeoutSeconds: 30 }, async (request) => {
  requireOwner(request);
  const cacheRef = db.collection('exchangeRates').doc('bcv_eur');
  const snap = await cacheRef.get();
  const cached = snap.exists ? snap.data() : null;
  const isFresh = cached?.fetchedAt && Date.now() - cached.fetchedAt.toMillis() < BCV_CACHE_TTL_MS;

  if (isFresh) {
    return { rate: cached.rate, rateDate: cached.rateDate || null, stale: false, source: 'cache' };
  }

  try {
    const res = await fetch(BCV_EUR_URL, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rate = Number(data.promedio ?? data.venta ?? data.compra);
    if (!rate || Number.isNaN(rate) || rate <= 0) throw new Error('Respuesta sin tasa válida');

    const rateDate = data.fechaActualizacion || null;
    await cacheRef.set({ rate, rateDate, fetchedAt: admin.firestore.FieldValue.serverTimestamp() });
    return { rate, rateDate, stale: false, source: 'bcv' };
  } catch (err) {
    logger.error('Error obteniendo tasa BCV EUR', err);
    if (cached?.rate) {
      return { rate: cached.rate, rateDate: cached.rateDate || null, stale: true, source: 'cache-stale' };
    }
    throw new HttpsError(
      'unavailable',
      'No se pudo obtener la tasa del BCV y no hay ninguna tasa guardada anteriormente.'
    );
  }
});

// ---------------------------------------------------------------------------
// Binance en vivo (API solo lectura: Spot + Fondos + Simple Earn Flexible)
// Se despliega en europe-west1 para evitar el bloqueo geográfico (HTTP 451)
// que Binance aplica a IPs de EE. UU. (us-central1).
// ---------------------------------------------------------------------------
const BINANCE_BASE_URLS = ['https://api.binance.com', 'https://api1.binance.com', 'https://api2.binance.com'];
const BINANCE_ASSETS = ['USDT', 'BTC', 'SOL', 'ETH', 'USDC'];

async function binanceFetch(path, { apiKey, apiSecret, params = {}, method = 'GET', signed = false }) {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) query.append(k, String(v));
  }
  if (signed) {
    query.append('timestamp', String(Date.now()));
    query.append('recvWindow', '10000');
    const sig = crypto.createHmac('sha256', apiSecret).update(query.toString()).digest('hex');
    query.append('signature', sig);
  }
  const qs = query.toString();
  let lastErr = null;
  for (const base of BINANCE_BASE_URLS) {
    const url = `${base}${path}${qs ? `?${qs}` : ''}`;
    try {
      const res = await fetch(url, {
        method,
        headers: apiKey ? { 'X-MBX-APIKEY': apiKey } : undefined,
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      if (res.status === 451) {
        lastErr = new Error(`HTTP 451 en ${base}`);
        continue;
      }
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text);
          if (parsed?.msg) msg = `Binance (${parsed.code || res.status}): ${parsed.msg}`;
        } catch {}
        throw new Error(msg);
      }
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (!String(err?.message || '').includes('451')) throw err;
    }
  }
  throw lastErr || new Error('No se pudo conectar a Binance.');
}

exports.getBinanceBalances = onCall(
  {
    region: 'europe-west1',
    secrets: [binanceApiKey, binanceApiSecret],
    cors: true,
    timeoutSeconds: 30,
  },
  async (request) => {
    requireOwner(request);
    const apiKey = (binanceApiKey.value() || '').trim();
    const apiSecret = (binanceApiSecret.value() || '').trim();
    if (!apiKey || !apiSecret || apiKey === 'PENDIENTE' || apiSecret === 'PENDIENTE') {
      throw new HttpsError(
        'failed-precondition',
        'Falta conectar tu API Key solo lectura de Binance. Créala en Binance (solo permiso "Enable Reading") y configúrala en Firebase Secrets.'
      );
    }

    try {
      const [spotData, fundingData, earnData, tickerData] = await Promise.all([
        binanceFetch('/api/v3/account', { apiKey, apiSecret, signed: true }),
        binanceFetch('/sapi/v1/asset/get-funding-asset', {
          apiKey,
          apiSecret,
          method: 'POST',
          signed: true,
        }).catch((err) => {
          logger.warn('Binance Funding wallet warning:', err?.message);
          return [];
        }),
        binanceFetch('/sapi/v1/simple-earn/flexible/position', {
          apiKey,
          apiSecret,
          params: { size: 100 },
          signed: true,
        }).catch((err) => {
          logger.warn('Binance Simple Earn warning:', err?.message);
          return { rows: [] };
        }),
        binanceFetch('/api/v3/ticker/price', {
          params: { symbols: JSON.stringify(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) },
          signed: false,
        }),
      ]);

      const qty = { USDT: 0, BTC: 0, SOL: 0, ETH: 0, USDC: 0 };

      // 1) Spot
      for (const b of spotData?.balances || []) {
        if (BINANCE_ASSETS.includes(b.asset)) {
          qty[b.asset] += Number(b.free || 0) + Number(b.locked || 0);
        }
      }

      // 2) Funding / Fondos (P2P)
      if (Array.isArray(fundingData)) {
        for (const b of fundingData) {
          if (BINANCE_ASSETS.includes(b.asset)) {
            qty[b.asset] +=
              Number(b.free || 0) +
              Number(b.locked || 0) +
              Number(b.freeze || 0) +
              Number(b.withdrawing || 0);
          }
        }
      }

      // 3) Simple Earn Flexible
      for (const row of earnData?.rows || []) {
        if (BINANCE_ASSETS.includes(row.asset)) {
          qty[row.asset] += Number(row.totalAmount || 0);
        }
      }

      const prices = { BTC: 0, ETH: 0, SOL: 0 };
      if (Array.isArray(tickerData)) {
        for (const t of tickerData) {
          if (t.symbol === 'BTCUSDT') prices.BTC = Number(t.price || 0);
          if (t.symbol === 'ETHUSDT') prices.ETH = Number(t.price || 0);
          if (t.symbol === 'SOLUSDT') prices.SOL = Number(t.price || 0);
        }
      }

      const r2 = (v) => Math.round(v * 100) / 100;
      const usd = {
        usdt: r2(qty.USDT),
        btc: r2(qty.BTC * prices.BTC),
        sol: r2(qty.SOL * prices.SOL),
        eth: r2(qty.ETH * prices.ETH),
        usdc: r2(qty.USDC),
      };
      const totalUsd = r2(usd.usdt + usd.btc + usd.sol + usd.eth);

      return {
        usd,
        qty: {
          usdt: Number(qty.USDT.toFixed(4)),
          btc: Number(qty.BTC.toFixed(8)),
          sol: Number(qty.SOL.toFixed(6)),
          eth: Number(qty.ETH.toFixed(6)),
          usdc: Number(qty.USDC.toFixed(4)),
        },
        prices: {
          btc: r2(prices.BTC),
          eth: r2(prices.ETH),
          sol: r2(prices.SOL),
        },
        totalUsd,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      logger.error('Error consultando Binance:', err);
      throw new HttpsError(
        'unavailable',
        err?.message || 'No se pudieron leer los saldos de Binance.'
      );
    }
  }
);

// ---------------------------------------------------------------------------
// Puente autenticado para Google Apps Script (Sheets, Alertas Bancos, Zarpes, Calendario)
// Expuesto bajo https://elpoblado5h-finanzaz.web.app/api/sync/<coleccion>[/<docId>]
// Requiere header `X-Sync-Secret` (o `Authorization: Bearer <secret>`) igual a `SYNC_SECRET`.
// ---------------------------------------------------------------------------
function decodeRestValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return String(v.stringValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('timestampValue' in v) {
    const d = new Date(v.timestampValue);
    return Number.isNaN(d.getTime()) ? String(v.timestampValue) : admin.firestore.Timestamp.fromDate(d);
  }
  if ('arrayValue' in v) {
    return Array.isArray(v.arrayValue?.values) ? v.arrayValue.values.map(decodeRestValue) : [];
  }
  if ('mapValue' in v) {
    return decodeRestFields(v.mapValue?.fields || {});
  }
  return null;
}

function decodeRestFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [key, val] of Object.entries(fields)) {
    out[key] = decodeRestValue(val);
  }
  return out;
}

function encodeRestValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { nullValue: null };
    return Number.isSafeInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (v instanceof admin.firestore.Timestamp || typeof v?.toDate === 'function') {
    return { timestampValue: v.toDate().toISOString() };
  }
  if (v instanceof Date) {
    return { timestampValue: v.toISOString() };
  }
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(encodeRestValue) } };
  }
  if (typeof v === 'object') {
    return { mapValue: { fields: encodeRestFields(v) } };
  }
  return { stringValue: String(v) };
}

function encodeRestFields(obj) {
  const fields = {};
  if (!obj || typeof obj !== 'object') return fields;
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    fields[key] = encodeRestValue(val);
  }
  return fields;
}

function extractSyncToken(req) {
  const custom = (req.get('x-sync-secret') || '').trim();
  if (custom) return custom;
  const authHeader = (req.get('authorization') || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function parseSyncRoute(rawPath) {
  const cleaned = String(rawPath || '')
    .replace(/^\/api\/sync(?=\/|$)/, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return { error: 'Ruta vacía.' };
  const parts = cleaned.split('/');
  if (parts.length > 2) return { error: 'Solo se permiten colecciones de primer nivel.' };
  const col = decodeURIComponent(parts[0]);
  if (!SYNC_COLLECTIONS.has(col)) return { error: `Colección no permitida: ${col}`, status: 403 };
  if (parts.length === 1) return { col, docId: null };
  const docId = decodeURIComponent(parts[1]);
  if (!docId || docId.includes('/') || docId === '.' || docId === '..') {
    return { error: 'ID de documento inválido.', status: 400 };
  }
  return { col, docId };
}

exports.syncBridge = onRequest(
  {
    region: 'us-central1',
    secrets: [syncSecret],
    cors: false,
    timeoutSeconds: 60,
  },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const expectedSecret = (syncSecret.value() || '').trim();
    if (!expectedSecret || expectedSecret === 'PENDIENTE') {
      res.status(503).json({ error: 'SYNC_SECRET no está configurado en Firebase Secrets.' });
      return;
    }

    const providedSecret = extractSyncToken(req);
    if (!secretsEqual(providedSecret, expectedSecret)) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    let route;
    try {
      route = parseSyncRoute(req.path);
    } catch {
      res.status(400).json({ error: 'Ruta mal formada.' });
      return;
    }
    if (route.error) {
      res.status(route.status || 400).json({ error: route.error });
      return;
    }

    const { col, docId } = route;
    const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || 'elpoblado5h-finanzaz';
    const docName = (id) => `projects/${projectId}/databases/(default)/documents/${col}/${id}`;
    const parsedUrl = new URL(req.originalUrl || req.url || '/', 'https://localhost');

    try {
      if (req.method === 'GET' && !docId) {
        const rawPageSize = Number(parsedUrl.searchParams.get('pageSize') || 300);
        const pageSize = Number.isFinite(rawPageSize) ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 500) : 300;
        const pageToken = parsedUrl.searchParams.get('pageToken') || '';

        let q = db.collection(col).orderBy(admin.firestore.FieldPath.documentId()).limit(pageSize + 1);
        if (pageToken) q = q.startAfter(pageToken);

        const snap = await q.get();
        const hasMore = snap.docs.length > pageSize;
        const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
        const documents = pageDocs.map((d) => ({
          name: docName(d.id),
          fields: encodeRestFields(d.data()),
        }));
        const body = { documents };
        if (hasMore && pageDocs.length > 0) {
          body.nextPageToken = pageDocs[pageDocs.length - 1].id;
        }
        res.status(200).json(body);
        return;
      }

      if (!docId) {
        res.status(405).json({ error: 'Se requiere ID de documento para este método.' });
        return;
      }

      const docRef = db.collection(col).doc(docId);

      if (req.method === 'GET') {
        const snap = await docRef.get();
        if (!snap.exists) {
          res.status(404).json({ error: 'Documento no encontrado.' });
          return;
        }
        res.status(200).json({
          name: docName(snap.id),
          fields: encodeRestFields(snap.data()),
        });
        return;
      }

      if (req.method === 'PATCH') {
        let payload = req.body;
        if (typeof payload === 'string') {
          try {
            payload = JSON.parse(payload);
          } catch {
            res.status(400).json({ error: 'JSON inválido.' });
            return;
          }
        }
        if (!payload || typeof payload !== 'object' || !payload.fields || typeof payload.fields !== 'object') {
          res.status(400).json({ error: 'Falta objeto `fields` en el cuerpo.' });
          return;
        }

        const decoded = decodeRestFields(payload.fields);
        const maskPaths = parsedUrl.searchParams.getAll('updateMask.fieldPaths').filter(Boolean);

        if (maskPaths.length > 0) {
          const patch = {};
          for (const key of maskPaths) {
            if (Object.prototype.hasOwnProperty.call(decoded, key)) {
              patch[key] = decoded[key];
            } else {
              patch[key] = admin.firestore.FieldValue.delete();
            }
          }
          await docRef.set(patch, { merge: true });
        } else {
          await docRef.set(decoded);
        }

        res.status(200).json({
          name: docName(docId),
          fields: encodeRestFields(decoded),
        });
        return;
      }

      if (req.method === 'DELETE') {
        await docRef.delete();
        res.status(200).json({});
        return;
      }

      res.status(405).json({ error: `Método no permitido: ${req.method}` });
    } catch (err) {
      logger.error(`Error en syncBridge (${req.method} ${col}/${docId || ''}):`, err);
      res.status(500).json({ error: err?.message || 'Error interno en syncBridge.' });
    }
  }
);

const PRIMARY_CALENDAR_ID = 'thomasrios98@gmail.com';
const CALENDAR_TIMEZONE = 'America/Caracas';
const AVAILABILITY_CACHE_TTL_MS = 60 * 1000;
const AVAILABILITY_EXCLUDE_REGEX =
  /aceite|mantenim|cambio|recordatorio|reparac|mec[aá]nic|taller|an[aá]lisis|cuota|pr[eé]stamo|inter[eé]s|factura|mensualidad|suscripci[oó]n/i;
let availabilityCache = { expiresAt: 0, payload: null };

async function getCalendarReadonlyToken() {
  const res = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/calendar.readonly',
    { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) }
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Metadata token error ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data?.access_token) throw new Error('Metadata token vacío.');
  return data.access_token;
}

function addDaysYmd(ymd, delta) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function classifyCalendarEvents(items) {
  const sets = {
    kichi: new Set(),
    bebada: new Set(),
    lukisea: new Set(),
    yamaha: new Set(),
    apt: new Set(),
    wifi: new Set(),
  };

  for (const ev of items || []) {
    if (!ev || ev.status === 'cancelled') continue;
    const title = (ev.summary || '').trim();
    if (!title) continue;

    const isExplicitBlock = /^bloqueo\b/i.test(title);
    if (!isExplicitBlock && AVAILABILITY_EXCLUDE_REGEX.test(title)) continue;

    const desc = (ev.description || '').trim();
    const startD = (ev.start?.date || ev.start?.dateTime || '').slice(0, 10);
    const endRaw = (ev.end?.date || ev.end?.dateTime || '').slice(0, 10);
    if (!startD || !endRaw) continue;

    const hasApto = /apto\s*5h|apartamento\s*(el\s*poblado\s*)?5h|poblado\s*5h|\breserva\s+5h\b/i.test(title);
    const hasKichi = /kichi/i.test(title);
    const hasBebada = /bebada/i.test(title);
    const hasLukisea = /luki\s*sea/i.test(title);
    const hasYamaha = /yamaha|sx\s*230/i.test(title);
    const hasBoat = hasKichi || hasBebada || hasLukisea || hasYamaha;

    const wifiScope = hasBoat ? `${title}\n${desc}` : title;
    const mentionsStarlink = /starlink/i.test(wifiScope);
    const mentionsBoatWifi = hasBoat && /wi[\s-]?fi/i.test(title) && !hasApto;
    const excludesWifi = /sin\s+(starlink|wi[\s-]?fi)|no\s+starlink/i.test(wifiScope);
    const hasWifi = (mentionsStarlink || mentionsBoatWifi) && !excludesWifi;

    if (hasBoat || hasWifi) {
      let endD = endRaw;
      if (ev.end?.date) {
        endD = addDaysYmd(endRaw, -1);
      } else if (ev.end?.dateTime && ev.end.dateTime.slice(11, 19) === '00:00:00' && endRaw > startD) {
        endD = addDaysYmd(endRaw, -1);
      }
      let cur = startD;
      for (let i = 0; i < 60 && cur <= endD; i++) {
        if (hasKichi) sets.kichi.add(cur);
        if (hasBebada) sets.bebada.add(cur);
        if (hasLukisea) sets.lukisea.add(cur);
        if (hasYamaha) sets.yamaha.add(cur);
        if (hasWifi) sets.wifi.add(cur);
        cur = addDaysYmd(cur, 1);
      }
    }

    if (hasApto) {
      const checkout = ev.end?.date ? addDaysYmd(endRaw, -1) : endRaw;
      let cur = startD;
      for (let i = 0; i < 60 && cur < checkout; i++) {
        sets.apt.add(cur);
        cur = addDaysYmd(cur, 1);
      }
    }
  }

  return {
    kichi: [...sets.kichi].sort(),
    bebada: [...sets.bebada].sort(),
    lukisea: [...sets.lukisea].sort(),
    yamaha: [...sets.yamaha].sort(),
    apt: [...sets.apt].sort(),
    wifi: [...sets.wifi].sort(),
  };
}

/**
 * Endpoint público de solo lectura que consulta directamente el calendario principal
 * (vía Service Account con permiso `reader`) y devuelve únicamente las fechas ocupadas
 * por unidad (sin nombres de clientes, teléfonos ni eventos personales).
 * Elimina por completo la dependencia de Google Apps Script para la disponibilidad web.
 */
exports.getPublicAvailability = onRequest(
  {
    region: 'us-central1',
    cors: true,
    invoker: 'public',
    timeoutSeconds: 30,
  },
  async (req, res) => {
    if (req.method !== 'GET') {
      res.status(405).json({ error: 'Solo se permite GET.' });
      return;
    }

    const parsedUrl = new URL(req.originalUrl || req.url || '/', 'https://localhost');
    const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';

    if (!forceRefresh && availabilityCache.payload && Date.now() < availabilityCache.expiresAt) {
      res.set('Cache-Control', 'public, max-age=60, s-maxage=60');
      res.status(200).json({ ...availabilityCache.payload, cached: true });
      return;
    }

    try {
      const token = await getCalendarReadonlyToken();
      const timeMin = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const timeMax = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

      const allItems = [];
      let pageToken = '';
      for (let page = 0; page < 10; page++) {
        const params = new URLSearchParams({
          timeMin,
          timeMax,
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: '250',
          timeZone: CALENDAR_TIMEZONE,
        });
        if (pageToken) params.set('pageToken', pageToken);

        const calUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(PRIMARY_CALENDAR_ID)}/events?${params.toString()}`;
        const calRes = await fetch(calUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        });
        if (!calRes.ok) {
          const errBody = await calRes.text().catch(() => '');
          throw new Error(`Calendar API ${calRes.status}: ${errBody.slice(0, 300)}`);
        }
        const data = await calRes.json();
        if (Array.isArray(data.items)) allItems.push(...data.items);
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
      }

      const booked = classifyCalendarEvents(allItems);
      const payload = {
        ok: true,
        updatedAt: new Date().toISOString(),
        booked,
      };
      availabilityCache = {
        expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS,
        payload,
      };

      res.set('Cache-Control', forceRefresh ? 'no-store' : 'public, max-age=60, s-maxage=60');
      res.status(200).json({ ...payload, cached: false });
    } catch (err) {
      logger.error('Error en getPublicAvailability:', err);
      if (availabilityCache.payload) {
        res.set('Cache-Control', 'no-store');
        res.status(200).json({ ...availabilityCache.payload, cached: true, stale: true });
        return;
      }
      res.status(502).json({ ok: false, error: 'No se pudo consultar la disponibilidad.' });
    }
  }
);


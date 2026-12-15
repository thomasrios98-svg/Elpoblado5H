const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('node:crypto');

admin.initializeApp();
const db = admin.firestore();

const anthropicApiKey = defineSecret('ANTHROPIC_API_KEY');
const anthropicModel = defineString('ANTHROPIC_MODEL', { default: 'claude-sonnet-5' });
const binanceApiKey = defineSecret('BINANCE_API_KEY');
const binanceApiSecret = defineSecret('BINANCE_API_SECRET');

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
exports.getBcvEurRate = onCall({ cors: true, timeoutSeconds: 30 }, async () => {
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
  async () => {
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

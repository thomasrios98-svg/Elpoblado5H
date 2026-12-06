const STORAGE_KEY = 'ep5h_sheets_sync_config';

function readLocalConfig() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
      return {
        url: parsed.url.trim(),
        secret: typeof parsed.secret === 'string' ? parsed.secret.trim() : '',
      };
    }
  } catch {
    // Ignore storage errors (private mode, etc.)
  }
  return null;
}

export function getSheetsConfig() {
  const envUrl = (import.meta.env.VITE_SHEETS_WEBHOOK_URL || '').trim();
  const envSecret = (import.meta.env.VITE_SHEETS_WEBHOOK_SECRET || '').trim();
  const local = readLocalConfig();

  if (local) {
    return {
      url: local.url,
      secret: local.secret,
      source: 'local',
      hasEnv: Boolean(envUrl),
      configured: Boolean(local.url),
    };
  }

  if (envUrl) {
    return {
      url: envUrl,
      secret: envSecret,
      source: 'env',
      hasEnv: true,
      configured: true,
    };
  }

  return {
    url: '',
    secret: '',
    source: 'none',
    hasEnv: false,
    configured: false,
  };
}

export function saveLocalSheetsConfig({ url, secret = '' }) {
  const cleanUrl = String(url || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!cleanUrl) {
    clearLocalSheetsConfig();
    return getSheetsConfig();
  }
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ url: cleanUrl, secret: cleanSecret }));
  return getSheetsConfig();
}

export function clearLocalSheetsConfig() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  return getSheetsConfig();
}

export function normalizeMovementForSheet(mv) {
  return {
    id: String(mv.id || ''),
    date: String(mv.date || ''),
    type: mv.type === 'income' ? 'income' : 'expense',
    unit: mv.unit || null,
    category: mv.category || null,
    scope: mv.scope || null,
    method: String(mv.method || ''),
    amount: Number(Number(mv.amount || 0).toFixed(2)),
    description: String(mv.description || ''),
    note: mv.note ? String(mv.note) : null,
    repartido: Boolean(mv.repartido),
  };
}

let syncQueue = Promise.resolve();

function enqueue(fn) {
  const next = syncQueue.then(fn, fn);
  syncQueue = next.catch(() => {});
  return next;
}

/**
 * Envía un POST JSON al Web App de Google Apps Script usando text/plain para
 * evitar el preflight CORS OPTIONS (que Apps Script no soporta).
 */
export async function postSheetsWebhook(payload, configOverride) {
  const cfg = configOverride || getSheetsConfig();
  if (!cfg.url) {
    return { ok: false, skipped: true, error: 'Webhook de Google Sheets no configurado.' };
  }

  const body = JSON.stringify({
    ...payload,
    secret: cfg.secret || '',
  });

  const res = await fetch(cfg.url, {
    method: 'POST',
    redirect: 'follow',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8',
    },
    body,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `Respuesta inesperada de Apps Script (HTTP ${res.status}). Verifica que la Web App esté desplegada con acceso "Cualquier persona".`
    );
  }

  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Error HTTP ${res.status} al sincronizar con Google Sheets.`);
  }

  return data;
}

export function pushUpsertToSheet(movement) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'upsert',
      movement: normalizeMovementForSheet(movement),
    })
  );
}

export function pushDeleteToSheet(id) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'delete',
      id: String(id),
    })
  );
}

export function pushAllToSheet(movements) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'syncAll',
      movements: movements.map(normalizeMovementForSheet),
    })
  );
}

export function pushRepartoUpsertToSheet(repartoMov) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'upsertReparto',
      repartoMov: {
        id: String(repartoMov.id || ''),
        fecha: String(repartoMov.fecha || ''),
        de: String(repartoMov.de || ''),
        a: String(repartoMov.a || ''),
        monto: Number(Number(repartoMov.monto || 0).toFixed(2)),
        reponer: Boolean(repartoMov.reponer),
        nota: repartoMov.nota ? String(repartoMov.nota) : null,
      },
    })
  );
}

export function pushRepartoDeleteToSheet(id) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'deleteReparto',
      id: String(id),
    })
  );
}

export function pushPagoUpsertToSheet(pago) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'upsertPago',
      pago: {
        id: String(pago.id || ''),
        title: String(pago.title || ''),
        totalAmount: Number(Number(pago.totalAmount || 0).toFixed(2)),
        paidAmount: Number(Number(pago.paidAmount || 0).toFixed(2)),
        status: pago.status === 'paid' ? 'paid' : 'pending',
        priority: pago.priority || 'media',
        dueDate: pago.dueDate || null,
        category: pago.category || 'Otros',
        scope: pago.scope || 'general',
        unit: pago.unit || null,
        monthly: Boolean(pago.monthly),
        note: pago.note ? String(pago.note) : null,
      },
    })
  );
}

export function pushPagoDeleteToSheet(id) {
  return enqueue(() =>
    postSheetsWebhook({
      action: 'deletePago',
      id: String(id),
    })
  );
}

export function pingSheetsWebhook(configOverride) {
  return postSheetsWebhook({ action: 'ping' }, configOverride);
}

/**
 * El Poblado 5H · Finanzas — Sincronización bidireccional en tiempo real con Google Sheets
 * =======================================================================================
 * Dirección 1 (Web → Google Sheet):
 *   La app web envía un webhook HTTP POST (`doPost`) cada vez que se agrega, edita o
 *   elimina un movimiento (o al pulsar "Sincronizar todo").
 *
 * Dirección 2 (Google Sheet / Gemini → Web):
 *   - Los triggers instalables (`onEditTrigger` y `onChangeTrigger`) sincronizan al
 *     instante cualquier edición o eliminación manual hecha en Google Sheets.
 *   - Además, el trigger programado cada 1 minuto (`pollSheetChangesTrigger`) detecta
 *     filas agregadas, editadas o borradas por **Gemini** o APIs externas (ya que Google
 *     Sheets no dispara `onEdit` para cambios hechos por Gemini/API) y las sincroniza
 *     automáticamente con Firestore. Como la web escucha Firestore con `onSnapshot`,
 *     los cambios aparecen en la web sin recargar.
 */

const CONFIG = {
  FIREBASE_PROJECT_ID: 'elpoblado5h-finanzaz',
  COLLECTION: 'movements',
  SHEET_NAME: 'Movimientos',
  STATE_SHEET_NAME: '_SyncState',
  REPARTO_COLLECTION: 'repartoMovs',
  REPARTO_SHEET_NAME: 'Reparto',
  REPARTO_STATE_SHEET_NAME: '_SyncStateReparto',
  PAGOS_COLLECTION: 'scheduledPayments',
  PAGOS_SHEET_NAME: 'Pagos',
  PAGOS_STATE_SHEET_NAME: '_SyncStatePagos',
  // Opcional: si escribes una clave aquí (ej. 'mi-clave-secreta-5h'), pon la misma
  // en VITE_SHEETS_WEBHOOK_SECRET (o en el panel de configuración de la web).
  // Déjalo vacío '' si no deseas requerir token en el webhook.
  WEBHOOK_SECRET: '',
};

const REPARTO_HEADERS = [
  'ID',
  'Fecha',
  'De',
  'A',
  'Monto (USD)',
  'Reponer',
  'Nota',
  'Estado sincronización',
];

const RCOL = {
  ID: 1,
  DATE: 2,
  FROM: 3,
  TO: 4,
  AMOUNT: 5,
  REPONER: 6,
  NOTE: 7,
  STATUS: 8,
};

const REPARTO_ACCOUNTS = [
  { id: 'usdt', label: 'Binance USDT' },
  { id: 'bofa6614', label: 'BofA 6614' },
  { id: 'sol', label: 'Binance SOL' },
  { id: 'chase_mant', label: 'Chase · mantenimiento' },
  { id: 'eth', label: 'Binance ETH' },
  { id: 'bofa4962', label: 'BofA 4962' },
  { id: 'btc', label: 'Binance BTC' },
  { id: 'chase_ops', label: 'Chase · operación' },
  { id: 'banesco', label: 'Bolívares (Bs)' },
  { id: 'efectivo', label: 'Efectivo Tucacas' },
  { id: 'ajuste', label: 'Saldo inicial / ajuste' },
];

const REPARTO_ACCOUNT_LABEL_BY_ID = {};
REPARTO_ACCOUNTS.forEach(function (a) {
  REPARTO_ACCOUNT_LABEL_BY_ID[a.id] = a.label;
});

const PAGOS_HEADERS = [
  'ID',
  'Concepto',
  'Monto total (USD)',
  'Abonado (USD)',
  'Estado',
  'Prioridad',
  'Fecha límite',
  'Categoría',
  'Alcance',
  'Unidad',
  'Mensual',
  'Nota',
  'Estado sincronización',
];

const PCOL = {
  ID: 1,
  TITLE: 2,
  TOTAL: 3,
  PAID: 4,
  STATUS_PAY: 5,
  PRIORITY: 6,
  DUE: 7,
  CATEGORY: 8,
  SCOPE: 9,
  UNIT: 10,
  MONTHLY: 11,
  NOTE: 12,
  SYNC_STATUS: 13,
};

const HEADERS = [
  'ID',
  'Fecha',
  'Tipo',
  'Unidad',
  'Categoría',
  'Alcance',
  'Método de pago',
  'Monto (USD)',
  'Descripción',
  'Nota',
  'Repartido',
  'Estado sincronización',
];

const COL = {
  ID: 1,
  DATE: 2,
  TYPE: 3,
  UNIT: 4,
  CATEGORY: 5,
  SCOPE: 6,
  METHOD: 7,
  AMOUNT: 8,
  DESCRIPTION: 9,
  NOTE: 10,
  REPARTIDO: 11,
  STATUS: 12,
};

const UNITS = [
  { id: 'apto5h', label: 'Apto 5H' },
  { id: 'kichi', label: 'Kichi' },
  { id: 'yamaha', label: 'Yamaha' },
  { id: 'lukisea', label: 'Luki Sea' },
  { id: 'bebada', label: 'La Bebada' },
];

const PAYMENT_METHODS = [
  { id: 'pago_movil', label: 'Pago Móvil' },
  { id: 'zelle', label: 'Zelle' },
  { id: 'binance', label: 'Binance Pay (USDT)' },
  { id: 'tarjeta', label: 'Tarjeta internacional' },
  { id: 'efectivo', label: 'Efectivo' },
];

const EXPENSE_CATEGORIES = [
  'Mantenimiento',
  'Servicios (luz/agua/gas)',
  'Internet/Cable',
  'Limpieza',
  'Insumos',
  'Personal',
  'Comisiones',
  'Impuestos',
  'Seguros',
  'Marketing',
  'Reparaciones',
  'Marina/Muelle',
  'Gasolina',
  'Intereses',
  'Pago de préstamo',
  'Diferencia cambiaria',
  'Liquidación propietario',
  'Otros',
];

const UNIT_LABEL_BY_ID = {};
UNITS.forEach(function (u) {
  UNIT_LABEL_BY_ID[u.id] = u.label;
});

const METHOD_LABEL_BY_ID = {};
PAYMENT_METHODS.forEach(function (m) {
  METHOD_LABEL_BY_ID[m.id] = m.label;
});

function getSyncBaseUrl_() {
  const prop = PropertiesService.getScriptProperties().getProperty('SYNC_BRIDGE_URL');
  return String(prop || 'https://elpoblado5h-finanzaz.web.app/api/sync').replace(/\/+$/, '');
}

function getSyncHeaders_() {
  const secret = String(PropertiesService.getScriptProperties().getProperty('SYNC_SECRET') || '').trim();
  if (!secret) {
    throw new Error(
      'Falta configurar SYNC_SECRET en Script Properties (usa el menú "El Poblado 5H → Configurar clave SYNC_SECRET" o Propiedades del proyecto).'
    );
  }
  return { 'X-Sync-Secret': secret };
}

function syncCollectionUrl_(col) {
  return getSyncBaseUrl_() + '/' + col;
}

/* ========================================================================== *
 *  MENÚ Y CONFIGURACIÓN INICIAL EN GOOGLE SHEETS                             *
 * ========================================================================== */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('El Poblado 5H')
    .addItem('1. Configurar hoja y columnas', 'setupSheet')
    .addItem('2. Activar sincronización automática', 'installTriggers')
    .addSeparator()
    .addItem('3. Importar todo desde la web (Firestore → Sheet)', 'syncFromFirestore')
    .addItem('4. Sincronizar pendientes ahora (Sheet → Firestore)', 'syncPendingNow')
    .addItem('5. Re-enviar todo a la web (Sheet → Firestore)', 'pushAllSheetToFirestore')
    .addSeparator()
    .addItem('Configurar clave SYNC_SECRET', 'promptSyncSecret')
    .addItem('Desactivar sincronización automática', 'removeTriggers')
    .addToUi();
}

function promptSyncSecret() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt(
    'Configurar SYNC_SECRET',
    'Pega la clave SYNC_SECRET configurada en Firebase Secrets (se guarda de forma privada en Script Properties):',
    ui.ButtonSet.OK_CANCEL
  );
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const val = String(res.getResponseText() || '').trim();
  if (!val) {
    ui.alert('No se guardó ninguna clave porque el campo estaba vacío.');
    return;
  }
  PropertiesService.getScriptProperties().setProperty('SYNC_SECRET', val);
  ui.alert('SYNC_SECRET guardada correctamente.');
}

function setupSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateMovementsSheet_(ss);
  getOrCreateStateSheet_(ss);
  applySheetFormatting_(sheet);
  const rSheet = getOrCreateRepartoSheet_(ss);
  getOrCreateRepartoStateSheet_(ss);
  applyRepartoSheetFormatting_(rSheet);
  const pSheet = getOrCreatePagosSheet_(ss);
  getOrCreatePagosStateSheet_(ss);
  applyPagosSheetFormatting_(pSheet);
  SpreadsheetApp.getUi().alert(
    'Hojas listas',
    'Se configuraron las columnas, formatos y listas desplegables en "' +
      CONFIG.SHEET_NAME +
      '", "' +
      CONFIG.REPARTO_SHEET_NAME +
      '" y "' +
      CONFIG.PAGOS_SHEET_NAME +
      '".',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

/**
 * Instala:
 * - onEditTrigger (ediciones manuales al instante)
 * - onChangeTrigger (eliminaciones/inserciones de filas al instante)
 * - pollSheetChangesTrigger (cada 1 minuto: detecta filas agregadas/editadas/borradas por Gemini o API)
 */
function installTriggers() {
  removeTriggers_(true);
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  ScriptApp.newTrigger('onEditTrigger').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('onChangeTrigger').forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger('pollSheetChangesTrigger').timeBased().everyMinutes(1).create();

  // Inicializa hashes de filas ya sincronizadas y empuja cualquier fila pendiente (ej. creada por Gemini)
  const sheet = getOrCreateMovementsSheet_(ss);
  const synced = syncPendingRowsInternal_(ss, sheet);

  SpreadsheetApp.getUi().alert(
    'Sincronización activada',
    'Quedaron instalados los triggers de edición, eliminación y detección automática cada 1 minuto (para cambios hechos por Gemini).\n' +
      (synced > 0 ? 'Además se sincronizaron ' + synced + ' fila(s) pendiente(s) ahora mismo.' : 'Todas las filas están al día.'),
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

function removeTriggers() {
  removeTriggers_(false);
}

function removeTriggers_(silent) {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    const fn = t.getHandlerFunction();
    if (fn === 'onEditTrigger' || fn === 'onChangeTrigger' || fn === 'pollSheetChangesTrigger') {
      ScriptApp.deleteTrigger(t);
    }
  });
  if (!silent) {
    SpreadsheetApp.getUi().alert('Triggers desactivados.');
  }
}

/* ========================================================================== *
 *  WEB APP ENDPOINTS (Web → Google Sheet)                                    *
 * ========================================================================== */

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!verifySecret_(params.secret || '')) {
      return jsonResponse_({ ok: false, error: 'Token secreto inválido.' });
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateMovementsSheet_(ss);
    const count = Math.max(0, sheet.getLastRow() - 1);
    return jsonResponse_({
      ok: true,
      service: 'elpoblado5h-finanzas-sheets-sync',
      sheet: CONFIG.SHEET_NAME,
      rows: count,
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getDocumentLock();
  try {
    lock.waitLock(15000);
    const raw = (e && e.postData && e.postData.contents) || '{}';
    const body = JSON.parse(raw);

    if (!verifySecret_(body.secret || '')) {
      return jsonResponse_({ ok: false, error: 'Token secreto inválido.' });
    }

    const action = body.action || '';
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateMovementsSheet_(ss);

    if (action === 'ping') {
      return jsonResponse_({
        ok: true,
        sheet: CONFIG.SHEET_NAME,
        rows: Math.max(0, sheet.getLastRow() - 1),
      });
    }

    if (action === 'upsert') {
      if (!body.movement || !body.movement.id) {
        return jsonResponse_({ ok: false, error: 'Falta movement.id.' });
      }
      markWebhookWrite_();
      const result = upsertMovementRow_(ss, sheet, body.movement, 'Web');
      return jsonResponse_({ ok: true, id: body.movement.id, result: result });
    }

    if (action === 'delete') {
      if (!body.id) {
        return jsonResponse_({ ok: false, error: 'Falta id para eliminar.' });
      }
      markWebhookWrite_();
      const deleted = deleteMovementRow_(ss, sheet, String(body.id));
      return jsonResponse_({ ok: true, id: String(body.id), deleted: deleted });
    }

    if (action === 'syncAll') {
      const movements = Array.isArray(body.movements) ? body.movements : [];
      markWebhookWrite_();
      const written = replaceAllRows_(ss, sheet, movements, 'Web');
      return jsonResponse_({ ok: true, count: written });
    }

    if (action === 'upsertReparto') {
      if (!body.repartoMov || !body.repartoMov.id) {
        return jsonResponse_({ ok: false, error: 'Falta repartoMov.id.' });
      }
      const rSheet = getOrCreateRepartoSheet_(ss);
      markWebhookWrite_();
      const result = upsertRepartoRow_(ss, rSheet, body.repartoMov, 'Web');
      return jsonResponse_({ ok: true, id: body.repartoMov.id, result: result });
    }

    if (action === 'deleteReparto') {
      if (!body.id) {
        return jsonResponse_({ ok: false, error: 'Falta id para eliminar.' });
      }
      const rSheet = getOrCreateRepartoSheet_(ss);
      markWebhookWrite_();
      const deleted = deleteRepartoRow_(ss, rSheet, String(body.id));
      return jsonResponse_({ ok: true, id: String(body.id), deleted: deleted });
    }

    if (action === 'upsertPago') {
      if (!body.pago || !body.pago.id) {
        return jsonResponse_({ ok: false, error: 'Falta pago.id.' });
      }
      const pSheet = getOrCreatePagosSheet_(ss);
      markWebhookWrite_();
      const result = upsertPagoRow_(ss, pSheet, body.pago, 'Web');
      return jsonResponse_({ ok: true, id: body.pago.id, result: result });
    }

    if (action === 'deletePago') {
      if (!body.id) {
        return jsonResponse_({ ok: false, error: 'Falta id para eliminar.' });
      }
      const pSheet = getOrCreatePagosSheet_(ss);
      markWebhookWrite_();
      const deleted = deletePagoRow_(ss, pSheet, String(body.id));
      return jsonResponse_({ ok: true, id: String(body.id), deleted: deleted });
    }

    return jsonResponse_({ ok: false, error: 'Acción no reconocida: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    try {
      lock.releaseLock();
    } catch (_e) {
      // ignore
    }
  }
}

/* ========================================================================== *
 *  TRIGGERS (Google Sheet / Gemini → Firestore → Web en tiempo real)         *
 * ========================================================================== */

function onEditTrigger(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  const sheetName = sheet.getName();
  if (
    sheetName !== CONFIG.SHEET_NAME &&
    sheetName !== CONFIG.REPARTO_SHEET_NAME &&
    sheetName !== CONFIG.PAGOS_SHEET_NAME
  ) {
    return;
  }

  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(15000)) return;

  try {
    const ss = sheet.getParent();
    if (sheetName === CONFIG.REPARTO_SHEET_NAME) {
      if (e.range.getColumn() === RCOL.STATUS && e.range.getNumColumns() === 1) return;
      syncPendingRepartoRowsInternal_(ss, sheet);
      return;
    }
    if (sheetName === CONFIG.PAGOS_SHEET_NAME) {
      if (e.range.getColumn() === PCOL.SYNC_STATUS && e.range.getNumColumns() === 1) return;
      syncPendingPagosRowsInternal_(ss, sheet);
      return;
    }

    const startRow = Math.max(2, e.range.getRow());
    const endRow = e.range.getLastRow();
    if (endRow < 2) return;

    if (e.range.getColumn() === COL.STATUS && e.range.getNumColumns() === 1) {
      return;
    }

    const tz = ss.getSpreadsheetTimeZone();
    const numRows = endRow - startRow + 1;
    const rows = sheet.getRange(startRow, 1, numRows, HEADERS.length).getValues();
    const stateMap = readStateMap_(ss);

    for (let i = 0; i < rows.length; i++) {
      const rowNum = startRow + i;
      syncSingleSheetRow_(sheet, rowNum, rows[i], tz, stateMap);
    }

    reconcileDeletedIds_(ss, sheet, stateMap, tz);
  } finally {
    lock.releaseLock();
  }
}

function onChangeTrigger(e) {
  if (!e) return;
  if (wasRecentWebhookWrite_()) return;

  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(15000)) return;

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
    if (sheet) syncPendingRowsInternal_(ss, sheet);
    const rSheet = ss.getSheetByName(CONFIG.REPARTO_SHEET_NAME);
    if (rSheet) syncPendingRepartoRowsInternal_(ss, rSheet);
    const pSheet = ss.getSheetByName(CONFIG.PAGOS_SHEET_NAME);
    if (pSheet) syncPendingPagosRowsInternal_(ss, pSheet);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Trigger cada 1 minuto: detecta automáticamente cualquier fila agregada,
 * editada o eliminada por Gemini o APIs externas (que no disparan `onEdit`).
 */
function pollSheetChangesTrigger() {
  if (wasRecentWebhookWrite_()) return;
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(10000)) return;

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
    if (sheet) syncPendingRowsInternal_(ss, sheet);
    const rSheet = ss.getSheetByName(CONFIG.REPARTO_SHEET_NAME);
    if (rSheet) syncPendingRepartoRowsInternal_(ss, rSheet);
    const pSheet = ss.getSheetByName(CONFIG.PAGOS_SHEET_NAME);
    if (pSheet) syncPendingPagosRowsInternal_(ss, pSheet);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Revisa en memoria todas las filas del Sheet contra `_SyncState`.
 * Solo llama a Firestore para filas nuevas (sin ID), modificadas (hash distinto),
 * pendientes (sin marca `✓ Sync`) o eliminadas.
 */
function syncPendingRowsInternal_(ss, sheet) {
  const tz = ss.getSpreadsheetTimeZone();
  const stateMap = readStateMap_(ss);
  const lastRow = sheet.getLastRow();
  let syncedCount = 0;
  let stateChanged = false;

  const currentIds = {};
  const nextStateRows = [];

  if (lastRow >= 2) {
    const rows = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const row = rows[i];
      const id = String(row[COL.ID - 1] || '').trim();
      const hasData = rowHasAnyData_(row);
      const status = String(row[COL.STATUS - 1] || '').trim();

      if (!hasData) {
        if (id) {
          firestoreDelete_(id);
          sheet.getRange(rowNum, COL.ID).clearContent();
          sheet.getRange(rowNum, COL.STATUS).clearContent();
          stateChanged = true;
        }
        continue;
      }

      const fp = rowFingerprint_(row, tz);
      const isAlreadySynced = Boolean(id && id in stateMap && stateMap[id] === fp && status.indexOf('✓ Sync') === 0);
      // Si ya tenía ID y marca ✓ Sync pero `_SyncState` aún no guardaba fingerprint (migración v1→v2), solo registramos el hash sin re-subir
      const isLegacyUntracked = Boolean(id && id in stateMap && !stateMap[id] && status.indexOf('✓ Sync') === 0);

      if (isAlreadySynced) {
        currentIds[id] = true;
        nextStateRows.push([id, fp]);
        continue;
      }

      if (isLegacyUntracked) {
        currentIds[id] = true;
        nextStateRows.push([id, fp]);
        stateChanged = true;
        continue;
      }

      const result = syncSingleSheetRow_(sheet, rowNum, row, tz, stateMap);
      if (result.ok && result.id) {
        syncedCount++;
        stateChanged = true;
        currentIds[result.id] = true;
        nextStateRows.push([result.id, result.fingerprint]);
      } else if (id) {
        currentIds[id] = true;
        nextStateRows.push([id, stateMap[id] || '']);
      }
    }
  }

  // Detectar IDs que estaban sincronizados y ya fueron eliminados del Sheet
  const knownIds = Object.keys(stateMap);
  for (let k = 0; k < knownIds.length; k++) {
    const oldId = knownIds[k];
    if (oldId && !currentIds[oldId]) {
      firestoreDelete_(oldId);
      stateChanged = true;
    }
  }

  if (stateChanged || nextStateRows.length !== knownIds.length) {
    saveStateRows_(ss, nextStateRows);
  }

  return syncedCount;
}

/* ========================================================================== *
 *  SINCRONIZACIÓN MANUAL DESDE EL MENÚ DEL SHEET                             *
 * ========================================================================== */

function syncPendingNow() {
  const lock = LockService.getDocumentLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateMovementsSheet_(ss);
    const synced = syncPendingRowsInternal_(ss, sheet);
    const rSheet = ss.getSheetByName(CONFIG.REPARTO_SHEET_NAME);
    const syncedReparto = rSheet ? syncPendingRepartoRowsInternal_(ss, rSheet) : 0;
    const pSheet = ss.getSheetByName(CONFIG.PAGOS_SHEET_NAME);
    const syncedPagos = pSheet ? syncPendingPagosRowsInternal_(ss, pSheet) : 0;
    const total = synced + syncedReparto + syncedPagos;
    try {
      SpreadsheetApp.getUi().alert(
        'Sincronización lista',
        total > 0
          ? 'Se sincronizaron ' + total + ' fila(s) pendiente(s) o editada(s) hacia la web.'
          : 'No había cambios pendientes; todo estaba al día.',
        SpreadsheetApp.getUi().ButtonSet.OK
      );
    } catch (_e) {
      // ignore
    }
    return total;
  } finally {
    lock.releaseLock();
  }
}

function syncFromFirestore() {
  const lock = LockService.getDocumentLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateMovementsSheet_(ss);
    const movements = firestoreListAll_();
    markWebhookWrite_();
    const count = replaceAllRows_(ss, sheet, movements, 'Firestore');
    const rSheet = getOrCreateRepartoSheet_(ss);
    const repartoMovs = firestoreListAllReparto_();
    const rCount = replaceAllRepartoRows_(ss, rSheet, repartoMovs, 'Firestore');
    const pSheet = getOrCreatePagosSheet_(ss);
    const pagos = firestoreListAllPagos_();
    const pCount = replaceAllPagosRows_(ss, pSheet, pagos, 'Firestore');
    try {
      SpreadsheetApp.getUi().alert(
        'Importación completa',
        'Se importaron ' + count + ' movimiento(s), ' + rCount + ' de Reparto y ' + pCount + ' de Pagos desde Firestore.',
        SpreadsheetApp.getUi().ButtonSet.OK
      );
    } catch (_e) {
      // ignore
    }
    return count + rCount + pCount;
  } finally {
    lock.releaseLock();
  }
}

function pushAllSheetToFirestore() {
  const lock = LockService.getDocumentLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateMovementsSheet_(ss);
    const lastRow = sheet.getLastRow();
    let synced = 0;
    let skipped = 0;

    if (lastRow >= 2) {
      const tz = ss.getSpreadsheetTimeZone();
      const rows = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
      const stateMap = readStateMap_(ss);
      for (let i = 0; i < rows.length; i++) {
        if (!rowHasAnyData_(rows[i])) continue;
        const res = syncSingleSheetRow_(sheet, i + 2, rows[i], tz, stateMap);
        if (res.ok) synced++;
        else skipped++;
      }
      reconcileDeletedIds_(ss, sheet, stateMap, tz);
    }

    try {
      SpreadsheetApp.getUi().alert(
        'Envío terminado',
        'Sincronizados: ' + synced + '\nIncompletos o con error (revisa columna L): ' + skipped,
        SpreadsheetApp.getUi().ButtonSet.OK
      );
    } catch (_e) {
      // ignore
    }
  } finally {
    lock.releaseLock();
  }
}

/* ========================================================================== *
 *  LÓGICA DE FILA INDIVIDUAL (Sheet → Firestore)                             *
 * ========================================================================== */

function syncSingleSheetRow_(sheet, rowNum, row, tz, stateMap) {
  const existingId = String(row[COL.ID - 1] || '').trim();
  const hasData = rowHasAnyData_(row);

  if (!hasData) {
    if (existingId) {
      firestoreDelete_(existingId);
      sheet.getRange(rowNum, COL.ID).clearContent();
      sheet.getRange(rowNum, COL.STATUS).clearContent();
      delete stateMap[existingId];
    } else if (row[COL.STATUS - 1]) {
      sheet.getRange(rowNum, COL.STATUS).clearContent();
    }
    return { ok: false };
  }

  const parsed = parseRowToMovement_(row, tz);
  if (parsed.error) {
    sheet.getRange(rowNum, COL.STATUS).setValue(parsed.error);
    return { ok: false };
  }

  const mv = parsed.movement;
  const isNew = !existingId || !(existingId in stateMap);
  const docId = existingId || generateId_();

  const res = firestorePatch_(docId, mv, isNew);
  if (!res.ok) {
    sheet.getRange(rowNum, COL.STATUS).setValue('⚠ Error Firestore: ' + res.error);
    return { ok: false };
  }

  const normalizedRow = row.slice();
  if (!existingId) {
    sheet.getRange(rowNum, COL.ID).setValue(docId);
    normalizedRow[COL.ID - 1] = docId;
  }
  if (parsed.autoDescription) {
    sheet.getRange(rowNum, COL.DESCRIPTION).setValue(mv.description);
    normalizedRow[COL.DESCRIPTION - 1] = mv.description;
  }
  if (mv.type === 'income') {
    if (row[COL.CATEGORY - 1]) {
      sheet.getRange(rowNum, COL.CATEGORY).clearContent();
      normalizedRow[COL.CATEGORY - 1] = '';
    }
    if (row[COL.SCOPE - 1]) {
      sheet.getRange(rowNum, COL.SCOPE).clearContent();
      normalizedRow[COL.SCOPE - 1] = '';
    }
  } else {
    if (parsed.autoScope) {
      const scopeLabel = mv.scope === 'general' ? 'General' : 'Individual';
      sheet.getRange(rowNum, COL.SCOPE).setValue(scopeLabel);
      normalizedRow[COL.SCOPE - 1] = scopeLabel;
    }
    if (mv.scope === 'general' && row[COL.UNIT - 1]) {
      sheet.getRange(rowNum, COL.UNIT).clearContent();
      normalizedRow[COL.UNIT - 1] = '';
    }
  }

  sheet.getRange(rowNum, COL.STATUS).setValue(statusStamp_('Sheet', tz));
  const fp = movementFingerprint_(mv);
  stateMap[docId] = fp;
  return { ok: true, id: docId, fingerprint: fp };
}

function parseRowToMovement_(row, tz) {
  const missing = [];

  const date = parseDateValue_(row[COL.DATE - 1], tz);
  if (!date) missing.push('Fecha (YYYY-MM-DD)');

  const type = parseType_(row[COL.TYPE - 1]);
  if (!type) missing.push('Tipo (Ingreso/Gasto)');

  const method = parseMethod_(row[COL.METHOD - 1]);
  if (!method) missing.push('Método de pago');

  const amount = parseAmount_(row[COL.AMOUNT - 1]);
  if (!(amount > 0)) missing.push('Monto > 0');

  let unit = parseUnit_(row[COL.UNIT - 1]);
  let category = parseCategory_(row[COL.CATEGORY - 1]);
  let scope = parseScope_(row[COL.SCOPE - 1]);
  let description = String(row[COL.DESCRIPTION - 1] || '').trim();
  const noteRaw = String(row[COL.NOTE - 1] || '').trim();
  const note = noteRaw || null;
  const repartido = parseBoolean_(row[COL.REPARTIDO - 1]);

  let autoDescription = false;
  let autoScope = false;

  if (type === 'income') {
    if (!unit) missing.push('Unidad');
    category = null;
    scope = null;
    if (!description && unit) {
      description = 'Alquiler ' + (UNIT_LABEL_BY_ID[unit] || unit);
      autoDescription = true;
    }
  } else if (type === 'expense') {
    if (!scope) {
      scope = unit ? 'individual' : 'general';
      autoScope = true;
    }
    if (scope === 'individual' && !unit) {
      missing.push('Unidad (gasto individual)');
    }
    if (scope === 'general') {
      unit = null;
    }
    if (!category) missing.push('Categoría');
    if (!description) missing.push('Descripción');
  } else if (!description) {
    missing.push('Descripción');
  }

  if (missing.length > 0) {
    return { error: '⏳ Faltan datos: ' + missing.join(', ') };
  }

  return {
    movement: {
      date: date,
      type: type,
      unit: unit || null,
      category: category || null,
      scope: scope || null,
      method: method,
      amount: amount,
      description: description,
      note: note,
      repartido: repartido,
    },
    autoDescription: autoDescription,
    autoScope: autoScope,
  };
}

/* ========================================================================== *
 *  ESCRITURA EN GOOGLE SHEET (Web / Firestore → Sheet)                       *
 * ========================================================================== */

function movementToRow_(mv, source, tz) {
  return [
    String(mv.id || ''),
    String(mv.date || ''),
    mv.type === 'income' ? 'Ingreso' : 'Gasto',
    mv.unit ? UNIT_LABEL_BY_ID[mv.unit] || mv.unit : '',
    mv.category || '',
    mv.scope === 'general' ? 'General' : mv.scope === 'individual' ? 'Individual' : '',
    METHOD_LABEL_BY_ID[mv.method] || mv.method || '',
    Number(mv.amount || 0),
    mv.description || '',
    mv.note || '',
    mv.repartido ? 'Sí' : 'No',
    statusStamp_(source, tz),
  ];
}

function upsertMovementRow_(ss, sheet, mv, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const rowValues = movementToRow_(mv, source, tz);
  const existingRow = findRowById_(sheet, String(mv.id));

  if (existingRow > 1) {
    sheet.getRange(existingRow, 1, 1, HEADERS.length).setValues([rowValues]);
    formatSingleDataRow_(sheet, existingRow);
    const stateMap = readStateMap_(ss);
    stateMap[String(mv.id)] = movementFingerprint_(mv);
    saveStateMap_(ss, stateMap);
    return 'updated';
  }

  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    sheet.getRange(2, 1, 1, HEADERS.length).setValues([rowValues]);
  } else {
    sheet.insertRowBefore(2);
    sheet.getRange(2, 1, 1, HEADERS.length).setValues([rowValues]);
  }
  formatSingleDataRow_(sheet, 2);
  const stateMap = readStateMap_(ss);
  stateMap[String(mv.id)] = movementFingerprint_(mv);
  saveStateMap_(ss, stateMap);
  return 'inserted';
}

function deleteMovementRow_(ss, sheet, id) {
  const existingRow = findRowById_(sheet, id);
  const stateMap = readStateMap_(ss);
  delete stateMap[id];
  saveStateMap_(ss, stateMap);

  if (existingRow > 1) {
    sheet.deleteRow(existingRow);
    return true;
  }
  return false;
}

function replaceAllRows_(ss, sheet, movements, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const sorted = movements.slice().sort(function (a, b) {
    return String(b.date || '').localeCompare(String(a.date || ''));
  });

  const rows = sorted.map(function (mv) {
    return movementToRow_(mv, source, tz);
  });

  const stateRows = sorted
    .filter(function (mv) {
      return Boolean(mv && mv.id);
    })
    .map(function (mv) {
      return [String(mv.id), movementFingerprint_(mv)];
    });
  saveStateRows_(ss, stateRows);

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, HEADERS.length).clearContent();
  }

  if (rows.length > 0) {
    const neededRows = rows.length + 1;
    if (neededRows > sheet.getMaxRows()) {
      sheet.insertRowsAfter(sheet.getMaxRows(), neededRows - sheet.getMaxRows());
    }
    sheet.getRange(2, 1, rows.length, HEADERS.length).setValues(rows);
  }

  applySheetFormatting_(sheet);
  return rows.length;
}

/* ========================================================================== *
 *  FIRESTORE REST API                                                        *
 * ========================================================================== */

function firestoreListAll_() {
  const all = [];
  let pageToken = '';
  const baseUrl = syncCollectionUrl_(CONFIG.COLLECTION);
  const headers = getSyncHeaders_();

  do {
    let url = baseUrl + '?pageSize=300';
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);

    const res = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: headers,
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code < 200 || code >= 300) {
      throw new Error('Firestore GET falló (' + code + '): ' + res.getContentText());
    }

    const data = JSON.parse(res.getContentText() || '{}');
    const docs = data.documents || [];
    for (let i = 0; i < docs.length; i++) {
      all.push(decodeFirestoreDoc_(docs[i]));
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return all;
}

function firestorePatch_(docId, mv, isNew) {
  const nowIso = new Date().toISOString();
  const fields = {
    date: { stringValue: mv.date },
    type: { stringValue: mv.type },
    unit: mv.unit ? { stringValue: mv.unit } : { nullValue: null },
    category: mv.category ? { stringValue: mv.category } : { nullValue: null },
    scope: mv.scope ? { stringValue: mv.scope } : { nullValue: null },
    method: { stringValue: mv.method },
    amount: { doubleValue: Number(mv.amount) },
    description: { stringValue: mv.description },
    note: mv.note ? { stringValue: mv.note } : { nullValue: null },
    repartido: { booleanValue: Boolean(mv.repartido) },
    updatedAt: { timestampValue: nowIso },
  };

  const maskPaths = [
    'date',
    'type',
    'unit',
    'category',
    'scope',
    'method',
    'amount',
    'description',
    'note',
    'repartido',
    'updatedAt',
  ];

  if (isNew) {
    fields.clientCreatedAt = { integerValue: String(Date.now()) };
    fields.createdAt = { timestampValue: nowIso };
    maskPaths.push('clientCreatedAt', 'createdAt');
  }

  const query = maskPaths
    .map(function (p) {
      return 'updateMask.fieldPaths=' + encodeURIComponent(p);
    })
    .join('&');

  const url = syncCollectionUrl_(CONFIG.COLLECTION) + '/' + encodeURIComponent(docId) + '?' + query;
  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code >= 200 && code < 300) {
    return { ok: true };
  }
  return { ok: false, error: 'HTTP ' + code + ' ' + res.getContentText().slice(0, 140) };
}

function firestoreDelete_(docId) {
  const url = syncCollectionUrl_(CONFIG.COLLECTION) + '/' + encodeURIComponent(docId);
  const res = UrlFetchApp.fetch(url, {
    method: 'delete',
    headers: getSyncHeaders_(),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  return (code >= 200 && code < 300) || code === 404;
}

function decodeFirestoreDoc_(doc) {
  const name = doc.name || '';
  const id = name.split('/').pop();
  const f = doc.fields || {};
  return {
    id: id,
    date: decodeValue_(f.date) || '',
    type: decodeValue_(f.type) || 'expense',
    unit: decodeValue_(f.unit),
    category: decodeValue_(f.category),
    scope: decodeValue_(f.scope),
    method: decodeValue_(f.method) || '',
    amount: Number(decodeValue_(f.amount) || 0),
    description: decodeValue_(f.description) || '',
    note: decodeValue_(f.note),
    repartido: Boolean(decodeValue_(f.repartido)),
  };
}

function decodeValue_(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  return null;
}

/* ========================================================================== *
 *  ESTADO DE SINCRONIZACIÓN Y DETECCIÓN DE CAMBIOS (_SyncState)              *
 * ========================================================================== */

function movementFingerprint_(mv) {
  return [
    String(mv.date || ''),
    mv.type === 'income' ? 'income' : 'expense',
    String(mv.unit || ''),
    String(mv.category || ''),
    String(mv.scope || ''),
    String(mv.method || ''),
    Number(Number(mv.amount || 0).toFixed(2)).toFixed(2),
    String(mv.description || '').trim(),
    String(mv.note || '').trim(),
    mv.repartido ? '1' : '0',
  ].join('|');
}

function rowFingerprint_(row, tz) {
  const parsed = parseRowToMovement_(row, tz);
  if (!parsed.error && parsed.movement) {
    return movementFingerprint_(parsed.movement);
  }
  return '';
}

function reconcileDeletedIds_(ss, sheet, stateMap, tz) {
  const currentIds = readSheetIds_(sheet);
  const currentSet = {};
  currentIds.forEach(function (id) {
    currentSet[id] = true;
  });

  const knownIds = Object.keys(stateMap);
  for (let i = 0; i < knownIds.length; i++) {
    const id = knownIds[i];
    if (id && !currentSet[id]) {
      firestoreDelete_(id);
      delete stateMap[id];
    }
  }

  // Guarda el mapa actualizado con los IDs presentes
  const nextRows = currentIds.map(function (id) {
    return [id, stateMap[id] || ''];
  });
  saveStateRows_(ss, nextRows);
}

function getOrCreateStateSheet_(ss) {
  let state = ss.getSheetByName(CONFIG.STATE_SHEET_NAME);
  if (!state) {
    state = ss.insertSheet(CONFIG.STATE_SHEET_NAME);
    state.getRange(1, 1, 1, 2).setValues([['synced_id', 'fingerprint']]);
    state.hideSheet();
  } else if (!state.getRange(1, 2).getValue()) {
    state.getRange(1, 1, 1, 2).setValues([['synced_id', 'fingerprint']]);
  }
  return state;
}

function readStateMap_(ss) {
  const state = getOrCreateStateSheet_(ss);
  const lastRow = state.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const vals = state.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < vals.length; i++) {
    const id = String(vals[i][0] || '').trim();
    if (id) map[id] = String(vals[i][1] || '');
  }
  return map;
}

function saveStateMap_(ss, map) {
  const rows = Object.keys(map).map(function (id) {
    return [id, String(map[id] || '')];
  });
  saveStateRows_(ss, rows);
}

function saveStateRows_(ss, rows) {
  const state = getOrCreateStateSheet_(ss);
  const unique = [];
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const id = String(rows[i][0] || '').trim();
    if (id && !seen[id]) {
      seen[id] = true;
      unique.push([id, String(rows[i][1] || '')]);
    }
  }

  const lastRow = state.getLastRow();
  if (lastRow > 1) {
    state.getRange(2, 1, lastRow - 1, 2).clearContent();
  }
  if (unique.length > 0) {
    const needed = unique.length + 1;
    if (needed > state.getMaxRows()) {
      state.insertRowsAfter(state.getMaxRows(), needed - state.getMaxRows());
    }
    state.getRange(2, 1, unique.length, 2).setValues(unique);
  }
}

/* ========================================================================== *
 *  HOJA, FORMATO Y VALIDACIONES                                              *
 * ========================================================================== */

function getOrCreateMovementsSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.SHEET_NAME);
  }
  const firstCell = String(sheet.getRange(1, 1).getValue() || '').trim();
  if (firstCell !== HEADERS[0]) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    applySheetFormatting_(sheet);
  }
  return sheet;
}

function applySheetFormatting_(sheet) {
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  const headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
  headerRange
    .setFontWeight('bold')
    .setBackground('#1e3a5f')
    .setFontColor('#ffffff')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);

  const widths = [170, 105, 90, 110, 180, 100, 165, 115, 280, 240, 85, 220];
  widths.forEach(function (w, idx) {
    sheet.setColumnWidth(idx + 1, w);
  });

  const dataRowCount = Math.max(1, sheet.getMaxRows() - 1);
  applyDataFormattingAndValidations_(sheet, 2, dataRowCount);
}

function formatSingleDataRow_(sheet, rowNum) {
  applyDataFormattingAndValidations_(sheet, rowNum, 1);
}

function applyDataFormattingAndValidations_(sheet, startRow, numRows) {
  const fullRange = sheet.getRange(startRow, 1, numRows, HEADERS.length);
  fullRange.setBackground(null).setFontWeight('normal').setFontColor('#1b2436');

  sheet.getRange(startRow, COL.ID, numRows, 1).setFontColor('#6b7688').setNumberFormat('@');
  sheet.getRange(startRow, COL.DATE, numRows, 1).setNumberFormat('yyyy-mm-dd');
  sheet.getRange(startRow, COL.AMOUNT, numRows, 1).setNumberFormat('#,##0.00');
  sheet.getRange(startRow, COL.STATUS, numRows, 1).setFontColor('#6b7688');

  const dvType = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Ingreso', 'Gasto'], true)
    .setAllowInvalid(true)
    .build();
  const dvUnit = SpreadsheetApp.newDataValidation()
    .requireValueInList(
      UNITS.map(function (u) {
        return u.label;
      }),
      true
    )
    .setAllowInvalid(true)
    .build();
  const dvCategory = SpreadsheetApp.newDataValidation()
    .requireValueInList(EXPENSE_CATEGORIES, true)
    .setAllowInvalid(true)
    .build();
  const dvScope = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Individual', 'General'], true)
    .setAllowInvalid(true)
    .build();
  const dvMethod = SpreadsheetApp.newDataValidation()
    .requireValueInList(
      PAYMENT_METHODS.map(function (m) {
        return m.label;
      }),
      true
    )
    .setAllowInvalid(true)
    .build();
  const dvRepartido = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Sí', 'No'], true)
    .setAllowInvalid(true)
    .build();

  sheet.getRange(startRow, COL.TYPE, numRows, 1).setDataValidation(dvType);
  sheet.getRange(startRow, COL.UNIT, numRows, 1).setDataValidation(dvUnit);
  sheet.getRange(startRow, COL.CATEGORY, numRows, 1).setDataValidation(dvCategory);
  sheet.getRange(startRow, COL.SCOPE, numRows, 1).setDataValidation(dvScope);
  sheet.getRange(startRow, COL.METHOD, numRows, 1).setDataValidation(dvMethod);
  sheet.getRange(startRow, COL.REPARTIDO, numRows, 1).setDataValidation(dvRepartido);
}

/* ========================================================================== *
 *  UTILIDADES Y PARSERS                                                      *
 * ========================================================================== */

function findRowById_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const ids = sheet.getRange(2, COL.ID, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === id) return i + 2;
  }
  return -1;
}

function readSheetIds_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const vals = sheet.getRange(2, COL.ID, lastRow - 1, 1).getValues();
  return vals
    .map(function (r) {
      return String(r[0] || '').trim();
    })
    .filter(Boolean);
}

function rowHasAnyData_(row) {
  for (let c = COL.DATE - 1; c <= COL.NOTE - 1; c++) {
    const v = row[c];
    if (v !== null && v !== undefined && String(v).trim() !== '') return true;
  }
  return false;
}

function norm_(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function parseDateValue_(val, tz) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz, 'yyyy-MM-dd');
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const dd = ('0' + dmy[1]).slice(-2);
    const mm = ('0' + dmy[2]).slice(-2);
    return dmy[3] + '-' + mm + '-' + dd;
  }
  return '';
}

function parseType_(val) {
  const n = norm_(val);
  if (n === 'ingreso' || n === 'income' || n === 'ingresos') return 'income';
  if (n === 'gasto' || n === 'expense' || n === 'egreso' || n === 'gastos') return 'expense';
  return '';
}

function parseUnit_(val) {
  const n = norm_(val).replace(/\s+/g, '');
  if (!n) return '';
  for (let i = 0; i < UNITS.length; i++) {
    if (n === norm_(UNITS[i].id) || n === norm_(UNITS[i].label).replace(/\s+/g, '')) {
      return UNITS[i].id;
    }
  }
  if (n.indexOf('bebada') !== -1) return 'bebada';
  return '';
}

function parseMethod_(val) {
  const n = norm_(val);
  if (!n) return '';
  for (let i = 0; i < PAYMENT_METHODS.length; i++) {
    const m = PAYMENT_METHODS[i];
    if (n === norm_(m.id) || n === norm_(m.label)) return m.id;
  }
  if (n.indexOf('pago') !== -1 || n === 'bs' || n === 'bolivares') return 'pago_movil';
  if (n.indexOf('binance') !== -1 || n.indexOf('usdt') !== -1) return 'binance';
  if (n.indexOf('tarjeta') !== -1) return 'tarjeta';
  if (n.indexOf('zelle') !== -1) return 'zelle';
  if (n.indexOf('efectivo') !== -1 || n === 'cash') return 'efectivo';
  return '';
}

function parseScope_(val) {
  const n = norm_(val);
  if (!n) return '';
  if (n === 'individual' || n === 'unidad') return 'individual';
  if (n === 'general' || n === 'compartido') return 'general';
  return '';
}

function parseCategory_(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  const n = norm_(raw);
  for (let i = 0; i < EXPENSE_CATEGORIES.length; i++) {
    if (norm_(EXPENSE_CATEGORIES[i]) === n) return EXPENSE_CATEGORIES[i];
  }
  return raw;
}

function parseAmount_(val) {
  if (typeof val === 'number' && !isNaN(val)) {
    return Math.round(val * 100) / 100;
  }
  let s = String(val || '')
    .trim()
    .replace(/[$€\s]/g, '');
  if (!s) return 0;
  if (/^\d{1,3}(\.\d{3})*,\d+$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d+,\d+$/.test(s)) {
    s = s.replace(',', '.');
  } else {
    s = s.replace(/,/g, '');
  }
  const num = Number(s);
  if (isNaN(num)) return 0;
  return Math.round(num * 100) / 100;
}

function parseBoolean_(val) {
  if (val === true) return true;
  const n = norm_(val);
  return n === 'si' || n === 'true' || n === '1' || n === 'yes' || n === 'x';
}

function generateId_() {
  return 'sh_' + Utilities.getUuid().replace(/-/g, '').slice(0, 17);
}

function statusStamp_(source, tz) {
  const ts = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm');
  return '✓ Sync ' + source + ' (' + ts + ')';
}

function verifySecret_(incoming) {
  const propSecret = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET');
  const expected = propSecret || CONFIG.WEBHOOK_SECRET || '';
  if (!expected) return true;
  return String(incoming || '') === expected;
}

function markWebhookWrite_() {
  CacheService.getDocumentCache().put('LAST_WEBHOOK_WRITE', String(Date.now()), 15);
}

function wasRecentWebhookWrite_() {
  const val = CacheService.getDocumentCache().get('LAST_WEBHOOK_WRITE');
  if (!val) return false;
  return Date.now() - Number(val) < 8000;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ========================================================================== *
 *  SINCRONIZACIÓN DE HOJA "Reparto" (Préstamos entre potes / movimientos)    *
 * ========================================================================== */

function getOrCreateRepartoSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.REPARTO_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.REPARTO_SHEET_NAME);
  }
  const firstCell = String(sheet.getRange(1, 1).getValue() || '').trim();
  if (firstCell !== REPARTO_HEADERS[0]) {
    sheet.getRange(1, 1, 1, REPARTO_HEADERS.length).setValues([REPARTO_HEADERS]);
    applyRepartoSheetFormatting_(sheet);
  }
  return sheet;
}

function applyRepartoSheetFormatting_(sheet) {
  sheet.getRange(1, 1, 1, REPARTO_HEADERS.length).setValues([REPARTO_HEADERS]);
  sheet
    .getRange(1, 1, 1, REPARTO_HEADERS.length)
    .setFontWeight('bold')
    .setBackground('#1e3a5f')
    .setFontColor('#ffffff')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);

  const widths = [170, 105, 175, 175, 115, 95, 280, 220];
  widths.forEach(function (w, idx) {
    sheet.setColumnWidth(idx + 1, w);
  });

  const dataRowCount = Math.max(1, sheet.getMaxRows() - 1);
  applyRepartoDataFormatting_(sheet, 2, dataRowCount);
}

function applyRepartoDataFormatting_(sheet, startRow, numRows) {
  sheet.getRange(startRow, 1, numRows, REPARTO_HEADERS.length).setBackground(null).setFontWeight('normal').setFontColor('#1b2436');
  sheet.getRange(startRow, RCOL.ID, numRows, 1).setFontColor('#6b7688').setNumberFormat('@');
  sheet.getRange(startRow, RCOL.DATE, numRows, 1).setNumberFormat('yyyy-mm-dd');
  sheet.getRange(startRow, RCOL.AMOUNT, numRows, 1).setNumberFormat('#,##0.00');
  sheet.getRange(startRow, RCOL.STATUS, numRows, 1).setFontColor('#6b7688');

  const accountLabels = REPARTO_ACCOUNTS.map(function (a) {
    return a.label;
  });
  const dvAcc = SpreadsheetApp.newDataValidation().requireValueInList(accountLabels, true).setAllowInvalid(true).build();
  const dvReponer = SpreadsheetApp.newDataValidation().requireValueInList(['Sí', 'No'], true).setAllowInvalid(true).build();

  sheet.getRange(startRow, RCOL.FROM, numRows, 1).setDataValidation(dvAcc);
  sheet.getRange(startRow, RCOL.TO, numRows, 1).setDataValidation(dvAcc);
  sheet.getRange(startRow, RCOL.REPONER, numRows, 1).setDataValidation(dvReponer);
}

function parseRepartoAccount_(val) {
  const n = norm_(val);
  if (!n) return '';
  for (let i = 0; i < REPARTO_ACCOUNTS.length; i++) {
    const a = REPARTO_ACCOUNTS[i];
    if (n === norm_(a.id) || n === norm_(a.label)) return a.id;
  }
  const isBinance = n.indexOf('binance') !== -1 || n.indexOf('cripto') !== -1;
  if (n.indexOf('6614') !== -1) return 'bofa6614';
  if (n.indexOf('4962') !== -1) return 'bofa4962';
  if (n.indexOf('usdt') !== -1) return 'usdt';
  if (n.indexOf('sol') !== -1) return 'sol';
  if (n.indexOf('eth') !== -1) return 'eth';
  if (n.indexOf('btc') !== -1) return 'btc';
  if (n.indexOf('chase') !== -1 && (n.indexOf('mant') !== -1 || n.indexOf('repar') !== -1)) return 'chase_mant';
  if (n.indexOf('chase') !== -1) return 'chase_ops';
  if (n.indexOf('efectivo') !== -1 || n.indexOf('tucacas') !== -1 || n === 'cash') return 'efectivo';
  if (n.indexOf('bolivar') !== -1 || n === 'bs' || n.indexOf('banesco') !== -1 || n.indexOf('bnc') !== -1 || n.indexOf('pago movil') !== -1) {
    return 'banesco';
  }
  if (n.indexOf('ajuste') !== -1 || n.indexOf('saldo inicial') !== -1) return 'ajuste';
  if (n.indexOf('prestamo') !== -1) return isBinance ? 'usdt' : 'bofa6614';
  if (n.indexOf('salario') !== -1 || n.indexOf('personal') !== -1) return isBinance ? 'eth' : 'bofa4962';
  if (n.indexOf('mant') !== -1) return isBinance ? 'sol' : 'chase_mant';
  if (n.indexOf('operac') !== -1 || n === 'ops') return isBinance ? 'btc' : 'chase_ops';
  return '';
}

function repartoRowHasAnyData_(row) {
  for (let c = RCOL.DATE - 1; c <= RCOL.NOTE - 1; c++) {
    const v = row[c];
    if (v !== null && v !== undefined && String(v).trim() !== '') return true;
  }
  return false;
}

function parseRepartoRow_(row, tz) {
  const missing = [];
  const fecha = parseDateValue_(row[RCOL.DATE - 1], tz);
  if (!fecha) missing.push('Fecha (YYYY-MM-DD)');

  const de = parseRepartoAccount_(row[RCOL.FROM - 1]);
  if (!de) missing.push('De (cuenta)');

  const a = parseRepartoAccount_(row[RCOL.TO - 1]);
  if (!a) missing.push('A (cuenta)');
  if (de && a && de === a) missing.push('Cuentas distintas');

  const monto = parseAmount_(row[RCOL.AMOUNT - 1]);
  if (!(monto > 0)) missing.push('Monto > 0');

  const reponer = parseBoolean_(row[RCOL.REPONER - 1]);
  const notaRaw = String(row[RCOL.NOTE - 1] || '').trim();
  const nota = notaRaw || null;

  if (missing.length > 0) {
    return { error: '⏳ Faltan datos: ' + missing.join(', ') };
  }
  return {
    repartoMov: { fecha: fecha, de: de, a: a, monto: monto, reponer: reponer, nota: nota },
  };
}

function repartoFingerprint_(t) {
  return [
    String(t.fecha || ''),
    String(t.de || ''),
    String(t.a || ''),
    Number(Number(t.monto || 0).toFixed(2)).toFixed(2),
    t.reponer ? '1' : '0',
    String(t.nota || '').trim(),
  ].join('|');
}

function repartoMovToRow_(t, source, tz) {
  return [
    String(t.id || ''),
    String(t.fecha || ''),
    REPARTO_ACCOUNT_LABEL_BY_ID[t.de] || t.de || '',
    REPARTO_ACCOUNT_LABEL_BY_ID[t.a] || t.a || '',
    Number(t.monto || 0),
    t.reponer ? 'Sí' : 'No',
    t.nota || '',
    statusStamp_(source, tz),
  ];
}

function getOrCreateRepartoStateSheet_(ss) {
  let state = ss.getSheetByName(CONFIG.REPARTO_STATE_SHEET_NAME);
  if (!state) {
    state = ss.insertSheet(CONFIG.REPARTO_STATE_SHEET_NAME);
    state.getRange(1, 1, 1, 2).setValues([['synced_id', 'fingerprint']]);
    state.hideSheet();
  }
  return state;
}

function readRepartoStateMap_(ss) {
  const state = getOrCreateRepartoStateSheet_(ss);
  const lastRow = state.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const vals = state.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < vals.length; i++) {
    const id = String(vals[i][0] || '').trim();
    if (id) map[id] = String(vals[i][1] || '');
  }
  return map;
}

function saveRepartoStateRows_(ss, rows) {
  const state = getOrCreateRepartoStateSheet_(ss);
  const unique = [];
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const id = String(rows[i][0] || '').trim();
    if (id && !seen[id]) {
      seen[id] = true;
      unique.push([id, String(rows[i][1] || '')]);
    }
  }
  const lastRow = state.getLastRow();
  if (lastRow > 1) state.getRange(2, 1, lastRow - 1, 2).clearContent();
  if (unique.length > 0) {
    const needed = unique.length + 1;
    if (needed > state.getMaxRows()) state.insertRowsAfter(state.getMaxRows(), needed - state.getMaxRows());
    state.getRange(2, 1, unique.length, 2).setValues(unique);
  }
}

function saveRepartoStateMap_(ss, map) {
  saveRepartoStateRows_(
    ss,
    Object.keys(map).map(function (id) {
      return [id, String(map[id] || '')];
    })
  );
}

function firestoreListAllReparto_() {
  const all = [];
  let pageToken = '';
  const baseUrl = syncCollectionUrl_(CONFIG.REPARTO_COLLECTION);
  const headers = getSyncHeaders_();
  do {
    let url = baseUrl + '?pageSize=300';
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = UrlFetchApp.fetch(url, { method: 'get', headers: headers, muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code < 200 || code >= 300) throw new Error('Firestore GET repartoMovs falló (' + code + ')');
    const data = JSON.parse(res.getContentText() || '{}');
    const docs = data.documents || [];
    for (let i = 0; i < docs.length; i++) {
      const f = docs[i].fields || {};
      all.push({
        id: (docs[i].name || '').split('/').pop(),
        fecha: decodeValue_(f.fecha) || '',
        de: decodeValue_(f.de) || '',
        a: decodeValue_(f.a) || '',
        monto: Number(decodeValue_(f.monto) || 0),
        reponer: Boolean(decodeValue_(f.reponer)),
        nota: decodeValue_(f.nota),
      });
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return all;
}

function firestorePatchReparto_(docId, t, isNew) {
  const nowIso = new Date().toISOString();
  const fields = {
    fecha: { stringValue: t.fecha },
    de: { stringValue: t.de },
    a: { stringValue: t.a },
    monto: { doubleValue: Number(t.monto) },
    reponer: { booleanValue: Boolean(t.reponer) },
    nota: t.nota ? { stringValue: t.nota } : { nullValue: null },
  };
  const maskPaths = ['fecha', 'de', 'a', 'monto', 'reponer', 'nota'];
  if (isNew) {
    fields.clientCreatedAt = { integerValue: String(Date.now()) };
    fields.createdAt = { timestampValue: nowIso };
    maskPaths.push('clientCreatedAt', 'createdAt');
  }
  const query = maskPaths
    .map(function (p) {
      return 'updateMask.fieldPaths=' + encodeURIComponent(p);
    })
    .join('&');
  const url = syncCollectionUrl_(CONFIG.REPARTO_COLLECTION) + '/' + encodeURIComponent(docId) + '?' + query;
  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code >= 200 && code < 300) return { ok: true };
  return { ok: false, error: 'HTTP ' + code + ' ' + res.getContentText().slice(0, 140) };
}

function firestoreDeleteReparto_(docId) {
  const url = syncCollectionUrl_(CONFIG.REPARTO_COLLECTION) + '/' + encodeURIComponent(docId);
  const res = UrlFetchApp.fetch(url, { method: 'delete', headers: getSyncHeaders_(), muteHttpExceptions: true });
  const code = res.getResponseCode();
  return (code >= 200 && code < 300) || code === 404;
}

function syncPendingRepartoRowsInternal_(ss, sheet) {
  const tz = ss.getSpreadsheetTimeZone();
  const stateMap = readRepartoStateMap_(ss);
  const lastRow = sheet.getLastRow();
  let syncedCount = 0;
  let stateChanged = false;
  const currentIds = {};
  const nextStateRows = [];

  if (lastRow >= 2) {
    const rows = sheet.getRange(2, 1, lastRow - 1, REPARTO_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const row = rows[i];
      const id = String(row[RCOL.ID - 1] || '').trim();
      const hasData = repartoRowHasAnyData_(row);
      const status = String(row[RCOL.STATUS - 1] || '').trim();

      if (!hasData) {
        if (id) {
          firestoreDeleteReparto_(id);
          sheet.getRange(rowNum, RCOL.ID).clearContent();
          sheet.getRange(rowNum, RCOL.STATUS).clearContent();
          stateChanged = true;
        }
        continue;
      }

      const parsed = parseRepartoRow_(row, tz);
      if (parsed.error) {
        sheet.getRange(rowNum, RCOL.STATUS).setValue(parsed.error);
        if (id) {
          currentIds[id] = true;
          nextStateRows.push([id, stateMap[id] || '']);
        }
        continue;
      }

      const fp = repartoFingerprint_(parsed.repartoMov);
      const isAlreadySynced = Boolean(id && id in stateMap && stateMap[id] === fp && status.indexOf('✓ Sync') === 0);
      if (isAlreadySynced) {
        currentIds[id] = true;
        nextStateRows.push([id, fp]);
        continue;
      }

      const isNew = !id || !(id in stateMap);
      const docId = id || generateId_();
      const res = firestorePatchReparto_(docId, parsed.repartoMov, isNew);
      if (!res.ok) {
        sheet.getRange(rowNum, RCOL.STATUS).setValue('⚠ Error Firestore: ' + res.error);
        if (id) {
          currentIds[id] = true;
          nextStateRows.push([id, stateMap[id] || '']);
        }
        continue;
      }

      if (!id) sheet.getRange(rowNum, RCOL.ID).setValue(docId);
      sheet.getRange(rowNum, RCOL.FROM).setValue(REPARTO_ACCOUNT_LABEL_BY_ID[parsed.repartoMov.de] || parsed.repartoMov.de);
      sheet.getRange(rowNum, RCOL.TO).setValue(REPARTO_ACCOUNT_LABEL_BY_ID[parsed.repartoMov.a] || parsed.repartoMov.a);
      sheet.getRange(rowNum, RCOL.REPONER).setValue(parsed.repartoMov.reponer ? 'Sí' : 'No');
      sheet.getRange(rowNum, RCOL.STATUS).setValue(statusStamp_('Sheet', tz));

      syncedCount++;
      stateChanged = true;
      currentIds[docId] = true;
      nextStateRows.push([docId, fp]);
    }
  }

  const knownIds = Object.keys(stateMap);
  for (let k = 0; k < knownIds.length; k++) {
    const oldId = knownIds[k];
    if (oldId && !currentIds[oldId]) {
      firestoreDeleteReparto_(oldId);
      stateChanged = true;
    }
  }

  if (stateChanged || nextStateRows.length !== knownIds.length) {
    saveRepartoStateRows_(ss, nextStateRows);
  }
  return syncedCount;
}

function upsertRepartoRow_(ss, sheet, t, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const rowValues = repartoMovToRow_(t, source, tz);
  const existingRow = findRowById_(sheet, String(t.id));

  if (existingRow > 1) {
    sheet.getRange(existingRow, 1, 1, REPARTO_HEADERS.length).setValues([rowValues]);
    applyRepartoDataFormatting_(sheet, existingRow, 1);
    const stateMap = readRepartoStateMap_(ss);
    stateMap[String(t.id)] = repartoFingerprint_(t);
    saveRepartoStateMap_(ss, stateMap);
    return 'updated';
  }

  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    sheet.getRange(2, 1, 1, REPARTO_HEADERS.length).setValues([rowValues]);
  } else {
    sheet.insertRowBefore(2);
    sheet.getRange(2, 1, 1, REPARTO_HEADERS.length).setValues([rowValues]);
  }
  applyRepartoDataFormatting_(sheet, 2, 1);
  const stateMap = readRepartoStateMap_(ss);
  stateMap[String(t.id)] = repartoFingerprint_(t);
  saveRepartoStateMap_(ss, stateMap);
  return 'inserted';
}

function deleteRepartoRow_(ss, sheet, id) {
  const existingRow = findRowById_(sheet, id);
  const stateMap = readRepartoStateMap_(ss);
  delete stateMap[id];
  saveRepartoStateMap_(ss, stateMap);
  if (existingRow > 1) {
    sheet.deleteRow(existingRow);
    return true;
  }
  return false;
}

function replaceAllRepartoRows_(ss, sheet, repartoMovs, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const sorted = repartoMovs.slice().sort(function (a, b) {
    return String(b.fecha || '').localeCompare(String(a.fecha || ''));
  });
  const rows = sorted.map(function (t) {
    return repartoMovToRow_(t, source, tz);
  });
  const stateRows = sorted
    .filter(function (t) {
      return Boolean(t && t.id);
    })
    .map(function (t) {
      return [String(t.id), repartoFingerprint_(t)];
    });
  saveRepartoStateRows_(ss, stateRows);

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, REPARTO_HEADERS.length).clearContent();
  if (rows.length > 0) {
    const needed = rows.length + 1;
    if (needed > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), needed - sheet.getMaxRows());
    sheet.getRange(2, 1, rows.length, REPARTO_HEADERS.length).setValues(rows);
  }
  applyRepartoSheetFormatting_(sheet);
  return rows.length;
}

/* ========================================================================== *
 *  SINCRONIZACIÓN DE HOJA "Pagos" (Pagos programados / cuentas por pagar)    *
 * ========================================================================== */

function getOrCreatePagosSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.PAGOS_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(CONFIG.PAGOS_SHEET_NAME);
  const firstCell = String(sheet.getRange(1, 1).getValue() || '').trim();
  if (firstCell !== PAGOS_HEADERS[0]) {
    sheet.getRange(1, 1, 1, PAGOS_HEADERS.length).setValues([PAGOS_HEADERS]);
    applyPagosSheetFormatting_(sheet);
  }
  return sheet;
}

function applyPagosSheetFormatting_(sheet) {
  sheet.getRange(1, 1, 1, PAGOS_HEADERS.length).setValues([PAGOS_HEADERS]);
  sheet
    .getRange(1, 1, 1, PAGOS_HEADERS.length)
    .setFontWeight('bold')
    .setBackground('#1e3a5f')
    .setFontColor('#ffffff')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);

  const widths = [170, 260, 120, 110, 95, 85, 105, 165, 95, 110, 80, 260, 210];
  widths.forEach(function (w, idx) {
    sheet.setColumnWidth(idx + 1, w);
  });

  const dataRowCount = Math.max(1, sheet.getMaxRows() - 1);
  applyPagosDataFormatting_(sheet, 2, dataRowCount);
}

function applyPagosDataFormatting_(sheet, startRow, numRows) {
  sheet.getRange(startRow, 1, numRows, PAGOS_HEADERS.length).setBackground(null).setFontWeight('normal').setFontColor('#1b2436');
  sheet.getRange(startRow, PCOL.ID, numRows, 1).setFontColor('#6b7688').setNumberFormat('@');
  sheet.getRange(startRow, PCOL.TOTAL, numRows, 1).setNumberFormat('#,##0.00');
  sheet.getRange(startRow, PCOL.PAID, numRows, 1).setNumberFormat('#,##0.00');
  sheet.getRange(startRow, PCOL.DUE, numRows, 1).setNumberFormat('yyyy-mm-dd');
  sheet.getRange(startRow, PCOL.SYNC_STATUS, numRows, 1).setFontColor('#6b7688');

  const dvStatus = SpreadsheetApp.newDataValidation().requireValueInList(['Pendiente', 'Pagado'], true).setAllowInvalid(true).build();
  const dvPriority = SpreadsheetApp.newDataValidation().requireValueInList(['Alta', 'Media', 'Baja'], true).setAllowInvalid(true).build();
  const dvCat = SpreadsheetApp.newDataValidation().requireValueInList(EXPENSE_CATEGORIES, true).setAllowInvalid(true).build();
  const dvScope = SpreadsheetApp.newDataValidation().requireValueInList(['Individual', 'General'], true).setAllowInvalid(true).build();
  const dvUnit = SpreadsheetApp.newDataValidation()
    .requireValueInList(
      UNITS.map(function (u) {
        return u.label;
      }),
      true
    )
    .setAllowInvalid(true)
    .build();
  const dvMonthly = SpreadsheetApp.newDataValidation().requireValueInList(['Sí', 'No'], true).setAllowInvalid(true).build();

  sheet.getRange(startRow, PCOL.STATUS_PAY, numRows, 1).setDataValidation(dvStatus);
  sheet.getRange(startRow, PCOL.PRIORITY, numRows, 1).setDataValidation(dvPriority);
  sheet.getRange(startRow, PCOL.CATEGORY, numRows, 1).setDataValidation(dvCat);
  sheet.getRange(startRow, PCOL.SCOPE, numRows, 1).setDataValidation(dvScope);
  sheet.getRange(startRow, PCOL.UNIT, numRows, 1).setDataValidation(dvUnit);
  sheet.getRange(startRow, PCOL.MONTHLY, numRows, 1).setDataValidation(dvMonthly);
}

function pagosRowHasAnyData_(row) {
  for (let c = PCOL.TITLE - 1; c <= PCOL.NOTE - 1; c++) {
    const v = row[c];
    if (v !== null && v !== undefined && String(v).trim() !== '') return true;
  }
  return false;
}

function parsePriority_(val) {
  const n = norm_(val);
  if (n === 'alta' || n === 'high') return 'alta';
  if (n === 'baja' || n === 'low') return 'baja';
  return 'media';
}

function parsePagoStatus_(val, paidAmount, totalAmount) {
  const n = norm_(val);
  if (n === 'pagado' || n === 'paid' || n === 'listo' || n === 'completado') return 'paid';
  if (totalAmount > 0 && paidAmount >= totalAmount - 0.005) return 'paid';
  return 'pending';
}

function parsePagoRow_(row, tz) {
  const missing = [];
  const title = String(row[PCOL.TITLE - 1] || '').trim();
  if (!title) missing.push('Concepto');

  const totalAmount = parseAmount_(row[PCOL.TOTAL - 1]);
  if (!(totalAmount > 0)) missing.push('Monto total > 0');

  let paidAmount = parseAmount_(row[PCOL.PAID - 1]);
  if (paidAmount < 0) paidAmount = 0;

  const status = parsePagoStatus_(row[PCOL.STATUS_PAY - 1], paidAmount, totalAmount);
  if (status === 'paid' && paidAmount < totalAmount) paidAmount = totalAmount;

  const priority = parsePriority_(row[PCOL.PRIORITY - 1]);
  const dueDate = parseDateValue_(row[PCOL.DUE - 1], tz) || null;
  const category = parseCategory_(row[PCOL.CATEGORY - 1]) || 'Otros';
  let unit = parseUnit_(row[PCOL.UNIT - 1]) || null;
  let scope = parseScope_(row[PCOL.SCOPE - 1]);
  if (!scope) scope = unit ? 'individual' : 'general';
  if (scope === 'general') unit = null;
  const monthly = parseBoolean_(row[PCOL.MONTHLY - 1]);
  const noteRaw = String(row[PCOL.NOTE - 1] || '').trim();
  const note = noteRaw || null;

  if (missing.length > 0) return { error: '⏳ Faltan datos: ' + missing.join(', ') };
  return {
    pago: {
      title: title,
      totalAmount: totalAmount,
      paidAmount: paidAmount,
      status: status,
      priority: priority,
      dueDate: dueDate,
      category: category,
      scope: scope,
      unit: unit,
      monthly: monthly,
      note: note,
    },
  };
}

function pagoFingerprint_(p) {
  return [
    String(p.title || '').trim(),
    Number(Number(p.totalAmount || 0).toFixed(2)).toFixed(2),
    Number(Number(p.paidAmount || 0).toFixed(2)).toFixed(2),
    p.status === 'paid' ? 'paid' : 'pending',
    String(p.priority || 'media'),
    String(p.dueDate || ''),
    String(p.category || 'Otros'),
    String(p.scope || 'general'),
    String(p.unit || ''),
    p.monthly ? '1' : '0',
    String(p.note || '').trim(),
  ].join('|');
}

function pagoToRow_(p, source, tz) {
  const prioLabel = p.priority === 'alta' ? 'Alta' : p.priority === 'baja' ? 'Baja' : 'Media';
  return [
    String(p.id || ''),
    String(p.title || ''),
    Number(p.totalAmount || 0),
    Number(p.paidAmount || 0),
    p.status === 'paid' ? 'Pagado' : 'Pendiente',
    prioLabel,
    String(p.dueDate || ''),
    p.category || 'Otros',
    p.scope === 'individual' ? 'Individual' : 'General',
    p.unit ? UNIT_LABEL_BY_ID[p.unit] || p.unit : '',
    p.monthly ? 'Sí' : 'No',
    p.note || '',
    statusStamp_(source, tz),
  ];
}

function getOrCreatePagosStateSheet_(ss) {
  let state = ss.getSheetByName(CONFIG.PAGOS_STATE_SHEET_NAME);
  if (!state) {
    state = ss.insertSheet(CONFIG.PAGOS_STATE_SHEET_NAME);
    state.getRange(1, 1, 1, 2).setValues([['synced_id', 'fingerprint']]);
    state.hideSheet();
  }
  return state;
}

function readPagosStateMap_(ss) {
  const state = getOrCreatePagosStateSheet_(ss);
  const lastRow = state.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const vals = state.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < vals.length; i++) {
    const id = String(vals[i][0] || '').trim();
    if (id) map[id] = String(vals[i][1] || '');
  }
  return map;
}

function savePagosStateRows_(ss, rows) {
  const state = getOrCreatePagosStateSheet_(ss);
  const unique = [];
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const id = String(rows[i][0] || '').trim();
    if (id && !seen[id]) {
      seen[id] = true;
      unique.push([id, String(rows[i][1] || '')]);
    }
  }
  const lastRow = state.getLastRow();
  if (lastRow > 1) state.getRange(2, 1, lastRow - 1, 2).clearContent();
  if (unique.length > 0) {
    const needed = unique.length + 1;
    if (needed > state.getMaxRows()) state.insertRowsAfter(state.getMaxRows(), needed - state.getMaxRows());
    state.getRange(2, 1, unique.length, 2).setValues(unique);
  }
}

function savePagosStateMap_(ss, map) {
  savePagosStateRows_(
    ss,
    Object.keys(map).map(function (id) {
      return [id, String(map[id] || '')];
    })
  );
}

function firestoreListAllPagos_() {
  const all = [];
  let pageToken = '';
  const baseUrl = syncCollectionUrl_(CONFIG.PAGOS_COLLECTION);
  const headers = getSyncHeaders_();
  do {
    let url = baseUrl + '?pageSize=300';
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = UrlFetchApp.fetch(url, { method: 'get', headers: headers, muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code < 200 || code >= 300) throw new Error('Firestore GET scheduledPayments falló (' + code + ')');
    const data = JSON.parse(res.getContentText() || '{}');
    const docs = data.documents || [];
    for (let i = 0; i < docs.length; i++) {
      const f = docs[i].fields || {};
      all.push({
        id: (docs[i].name || '').split('/').pop(),
        title: decodeValue_(f.title) || '',
        totalAmount: Number(decodeValue_(f.totalAmount) || 0),
        paidAmount: Number(decodeValue_(f.paidAmount) || 0),
        status: decodeValue_(f.status) || 'pending',
        priority: decodeValue_(f.priority) || 'media',
        dueDate: decodeValue_(f.dueDate),
        category: decodeValue_(f.category) || 'Otros',
        scope: decodeValue_(f.scope) || 'general',
        unit: decodeValue_(f.unit),
        monthly: Boolean(decodeValue_(f.monthly)),
        note: decodeValue_(f.note),
      });
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return all;
}

function firestorePatchPago_(docId, p, isNew) {
  const nowIso = new Date().toISOString();
  const fields = {
    title: { stringValue: p.title },
    totalAmount: { doubleValue: Number(p.totalAmount) },
    paidAmount: { doubleValue: Number(p.paidAmount || 0) },
    status: { stringValue: p.status === 'paid' ? 'paid' : 'pending' },
    priority: { stringValue: p.priority || 'media' },
    dueDate: p.dueDate ? { stringValue: p.dueDate } : { nullValue: null },
    category: { stringValue: p.category || 'Otros' },
    scope: { stringValue: p.scope || 'general' },
    unit: p.unit ? { stringValue: p.unit } : { nullValue: null },
    monthly: { booleanValue: Boolean(p.monthly) },
    note: p.note ? { stringValue: p.note } : { nullValue: null },
    updatedAt: { timestampValue: nowIso },
  };
  const maskPaths = [
    'title',
    'totalAmount',
    'paidAmount',
    'status',
    'priority',
    'dueDate',
    'category',
    'scope',
    'unit',
    'monthly',
    'note',
    'updatedAt',
  ];
  if (isNew) {
    fields.createdAt = { timestampValue: nowIso };
    maskPaths.push('createdAt');
  }
  const query = maskPaths
    .map(function (k) {
      return 'updateMask.fieldPaths=' + encodeURIComponent(k);
    })
    .join('&');
  const url = syncCollectionUrl_(CONFIG.PAGOS_COLLECTION) + '/' + encodeURIComponent(docId) + '?' + query;
  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code >= 200 && code < 300) return { ok: true };
  return { ok: false, error: 'HTTP ' + code + ' ' + res.getContentText().slice(0, 140) };
}

function firestoreDeletePago_(docId) {
  const url = syncCollectionUrl_(CONFIG.PAGOS_COLLECTION) + '/' + encodeURIComponent(docId);
  const res = UrlFetchApp.fetch(url, { method: 'delete', headers: getSyncHeaders_(), muteHttpExceptions: true });
  const code = res.getResponseCode();
  return (code >= 200 && code < 300) || code === 404;
}

function syncPendingPagosRowsInternal_(ss, sheet) {
  const tz = ss.getSpreadsheetTimeZone();
  const stateMap = readPagosStateMap_(ss);
  const lastRow = sheet.getLastRow();
  let syncedCount = 0;
  let stateChanged = false;
  const currentIds = {};
  const nextStateRows = [];

  if (lastRow >= 2) {
    const rows = sheet.getRange(2, 1, lastRow - 1, PAGOS_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const row = rows[i];
      const id = String(row[PCOL.ID - 1] || '').trim();
      const hasData = pagosRowHasAnyData_(row);
      const status = String(row[PCOL.SYNC_STATUS - 1] || '').trim();

      if (!hasData) {
        if (id) {
          firestoreDeletePago_(id);
          sheet.getRange(rowNum, PCOL.ID).clearContent();
          sheet.getRange(rowNum, PCOL.SYNC_STATUS).clearContent();
          stateChanged = true;
        }
        continue;
      }

      const parsed = parsePagoRow_(row, tz);
      if (parsed.error) {
        sheet.getRange(rowNum, PCOL.SYNC_STATUS).setValue(parsed.error);
        if (id) {
          currentIds[id] = true;
          nextStateRows.push([id, stateMap[id] || '']);
        }
        continue;
      }

      const p = parsed.pago;
      const fp = pagoFingerprint_(p);
      const isAlreadySynced = Boolean(id && id in stateMap && stateMap[id] === fp && status.indexOf('✓ Sync') === 0);
      if (isAlreadySynced) {
        currentIds[id] = true;
        nextStateRows.push([id, fp]);
        continue;
      }

      const isNew = !id || !(id in stateMap);
      const docId = id || generateId_();
      const res = firestorePatchPago_(docId, p, isNew);
      if (!res.ok) {
        sheet.getRange(rowNum, PCOL.SYNC_STATUS).setValue('⚠ Error Firestore: ' + res.error);
        if (id) {
          currentIds[id] = true;
          nextStateRows.push([id, stateMap[id] || '']);
        }
        continue;
      }

      if (!id) sheet.getRange(rowNum, PCOL.ID).setValue(docId);
      sheet.getRange(rowNum, PCOL.STATUS_PAY).setValue(p.status === 'paid' ? 'Pagado' : 'Pendiente');
      sheet.getRange(rowNum, PCOL.PRIORITY).setValue(p.priority === 'alta' ? 'Alta' : p.priority === 'baja' ? 'Baja' : 'Media');
      sheet.getRange(rowNum, PCOL.SCOPE).setValue(p.scope === 'individual' ? 'Individual' : 'General');
      sheet.getRange(rowNum, PCOL.MONTHLY).setValue(p.monthly ? 'Sí' : 'No');
      sheet.getRange(rowNum, PCOL.SYNC_STATUS).setValue(statusStamp_('Sheet', tz));

      syncedCount++;
      stateChanged = true;
      currentIds[docId] = true;
      nextStateRows.push([docId, fp]);
    }
  }

  const knownIds = Object.keys(stateMap);
  for (let k = 0; k < knownIds.length; k++) {
    const oldId = knownIds[k];
    if (oldId && !currentIds[oldId]) {
      firestoreDeletePago_(oldId);
      stateChanged = true;
    }
  }

  if (stateChanged || nextStateRows.length !== knownIds.length) {
    savePagosStateRows_(ss, nextStateRows);
  }
  return syncedCount;
}

function upsertPagoRow_(ss, sheet, p, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const rowValues = pagoToRow_(p, source, tz);
  const existingRow = findRowById_(sheet, String(p.id));

  if (existingRow > 1) {
    sheet.getRange(existingRow, 1, 1, PAGOS_HEADERS.length).setValues([rowValues]);
    applyPagosDataFormatting_(sheet, existingRow, 1);
    const stateMap = readPagosStateMap_(ss);
    stateMap[String(p.id)] = pagoFingerprint_(p);
    savePagosStateMap_(ss, stateMap);
    return 'updated';
  }

  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    sheet.getRange(2, 1, 1, PAGOS_HEADERS.length).setValues([rowValues]);
  } else {
    sheet.insertRowBefore(2);
    sheet.getRange(2, 1, 1, PAGOS_HEADERS.length).setValues([rowValues]);
  }
  applyPagosDataFormatting_(sheet, 2, 1);
  const stateMap = readPagosStateMap_(ss);
  stateMap[String(p.id)] = pagoFingerprint_(p);
  savePagosStateMap_(ss, stateMap);
  return 'inserted';
}

function deletePagoRow_(ss, sheet, id) {
  const existingRow = findRowById_(sheet, id);
  const stateMap = readPagosStateMap_(ss);
  delete stateMap[id];
  savePagosStateMap_(ss, stateMap);
  if (existingRow > 1) {
    sheet.deleteRow(existingRow);
    return true;
  }
  return false;
}

function replaceAllPagosRows_(ss, sheet, pagos, source) {
  const tz = ss.getSpreadsheetTimeZone();
  const prioOrder = { alta: 0, media: 1, baja: 2 };
  const sorted = pagos.slice().sort(function (a, b) {
    if ((a.status === 'paid') !== (b.status === 'paid')) return a.status === 'paid' ? 1 : -1;
    const pa = prioOrder[a.priority] !== undefined ? prioOrder[a.priority] : 1;
    const pb = prioOrder[b.priority] !== undefined ? prioOrder[b.priority] : 1;
    if (pa !== pb) return pa - pb;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });
  const rows = sorted.map(function (p) {
    return pagoToRow_(p, source, tz);
  });
  const stateRows = sorted
    .filter(function (p) {
      return Boolean(p && p.id);
    })
    .map(function (p) {
      return [String(p.id), pagoFingerprint_(p)];
    });
  savePagosStateRows_(ss, stateRows);

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, PAGOS_HEADERS.length).clearContent();
  if (rows.length > 0) {
    const needed = rows.length + 1;
    if (needed > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), needed - sheet.getMaxRows());
    sheet.getRange(2, 1, rows.length, PAGOS_HEADERS.length).setValues(rows);
  }
  applyPagosSheetFormatting_(sheet);
  return rows.length;
}

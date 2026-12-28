/**
 * El Poblado 5H — Sincronización automática de Calendario (Azul → Naranja)
 * =========================================================================
 * Permite controlar TODA la disponibilidad de elpoblado5h.com desde Gemini
 * o Apple Calendar (calendario principal / Azul), reflejando automáticamente
 * cada alta, cambio de fecha o cancelación en el calendario público (Naranja).
 *
 * Qué hace:
 *  - Lee tu calendario principal (Azul) desde ayer hasta +365 días.
 *  - Filtra ÚNICAMENTE reservas/salidas de El Poblado 5H:
 *      · Apartamento 5H  → "Reserva apto 5H"
 *      · Lancha Kichi    → "Salida Kichi"
 *      · Yamaha SX230    → "Salida Yamaha"
 *      · Luki Sea        → "Salida Luki Sea"
 *      · La Bebada       → "Salida La Bebada"
 *  - Ignora eventos personales, recordatorios y mantenimiento.
 *  - Limpia nombres de clientes, notas y ubicación antes de escribir en el
 *    calendario Naranja (que es público para la web).
 *  - Crea, actualiza y borra automáticamente en Naranja para que nunca haya
 *    duplicados ni fechas descuadradas.
 *
 * Instalación (una sola vez en https://script.google.com):
 *  1. Crea un proyecto nuevo (ej. "El Poblado 5H - Sync Calendario").
 *  2. Pega este código completo y guarda (Cmd/Ctrl + S).
 *  3. (Opcional) Ejecuta "vistaPrevia" para ver en el registro qué cambios haría.
 *  4. Ejecuta "activarSincronizacion" y acepta los permisos de Google Calendar.
 */

const CONFIG = {
  // Calendario público "Reservas El Poblado 5H" (Naranja) que lee elpoblado5h.com
  ORANGE_CALENDAR_ID:
    'e750ab27eac1f7b000b8d02fc0345135af3648636724bd82ca2c084c743fbb08@group.calendar.google.com',

  // Ventana de sincronización (en días respecto a hoy)
  DAYS_PAST: 1,
  DAYS_FUTURE: 365,

  // Palabras que indican eventos internos/personales que NO deben bloquear la web
  EXCLUDE_REGEX:
    /aceite|mantenim|cambio|recordatorio|reparac|mec[aá]nic|taller|an[aá]lisis|cuota|pr[eé]stamo|inter[eé]s|factura|mensualidad|suscripci[oó]n/i,

  // Sincronización automática de gastos de salida (marino, muelle, gasolina) → Finanzas (Firestore)
  FIREBASE_PROJECT_ID: 'elpoblado5h-finanzaz',
  SALIDA_AUTO_START: '2026-12-08',
  // Hora local (VET, 24h) a partir de la cual se suman las salidas del día de hoy.
  // Antes del mediodía (12:00 PM) solo cuenta hasta ayer, para no mezclar el lunes con la semana anterior.
  SALIDA_AUTO_CUTOFF_HOUR: 12,
  PERSONAL_OUTING_REGEX: /\b(thomas|papi|nelson)\b/i,
};

/* ========================================================================== *
 *  FUNCIONES PRINCIPALES (ejecuables desde el menú superior de Apps Script)  *
 * ========================================================================== */

/**
 * Ejecuta esto UNA SOLA VEZ para instalar los disparadores automáticos:
 *  1. Tiempo real: al crear, editar o borrar cualquier evento en tu calendario Azul.
 *  2. Respaldo: cada 5 minutos por seguridad.
 * También ejecuta la primera sincronización de inmediato.
 */
function activarSincronizacion() {
  desactivarSincronizacion();

  const userEmail = Session.getEffectiveUser().getEmail();

  // 1) Trigger en tiempo real al modificar tu calendario principal (Azul)
  ScriptApp.newTrigger('syncAzulANaranja')
    .forUserCalendar(userEmail)
    .onEventUpdated()
    .create();

  // 2) Trigger de respaldo cada 5 minutos
  ScriptApp.newTrigger('syncAzulANaranja')
    .timeBased()
    .everyMinutes(5)
    .create();

  Logger.log('✅ Triggers instalados para: ' + userEmail);
  syncAzulANaranja();
}

/**
 * Elimina los triggers automáticos si alguna vez quieres pausar la sincronización.
 */
function desactivarSincronizacion() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'syncAzulANaranja') {
      ScriptApp.deleteTrigger(t);
    }
  });
  Logger.log('Triggers previos eliminados (' + triggers.length + ').');
}

/**
 * Simula la sincronización SIN modificar el calendario Naranja.
 * Revisa el Registro de ejecución (Execution log) para verificar qué crearía o borraría.
 */
function vistaPrevia() {
  runSync_(true);
}

/**
 * Sincroniza ahora mismo Azul → Naranja (también la ejecutan los triggers).
 */
function syncAzulANaranja() {
  runSync_(false);
}

function getSyncBaseUrl_() {
  const prop = PropertiesService.getScriptProperties().getProperty('SYNC_BRIDGE_URL');
  return String(prop || 'https://syncbridge-tqo56nzbcq-uc.a.run.app').replace(/\/+$/, '');
}

function getSyncHeaders_() {
  const secret = String(PropertiesService.getScriptProperties().getProperty('SYNC_SECRET') || '').trim();
  if (!secret) {
    throw new Error(
      'Falta configurar SYNC_SECRET en Script Properties (Proyecto → Configuración del proyecto → Propiedades de la secuencia de comandos).'
    );
  }
  return { 'X-Sync-Secret': secret };
}

/**
 * Ejecuta esto UNA SOLA VEZ para autorizar el permiso de conexión con Finanzas (UrlFetchApp).
 */
function autorizarFinanzas() {
  const url = getSyncBaseUrl_() + '/scheduledPayments?pageSize=1';
  const res = UrlFetchApp.fetch(url, { method: 'get', headers: getSyncHeaders_(), muteHttpExceptions: true });
  Logger.log('✅ Conexión a Finanzas autorizada. HTTP ' + res.getResponseCode());
  syncAzulANaranja();
}

/**
 * Audita todos los eventos de Azul y Naranja (hoy a +365 días) sin modificar nada.
 * Muestra qué eventos de Azul SÍ pasaron a Naranja, cuáles fueron IGNORADOS y qué
 * fechas exactas quedan bloqueadas en el calendario Naranja (elpoblado5h.com).
 */
function auditarCalendarios() {
  const blueCal = CalendarApp.getDefaultCalendar();
  const orangeCal = CalendarApp.getCalendarById(CONFIG.ORANGE_CALENDAR_ID);
  if (!orangeCal) throw new Error('No se encontró el calendario Naranja.');

  const tz = blueCal.getTimeZone() || 'America/Caracas';
  const now = new Date();
  const windowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const windowEnd = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + CONFIG.DAYS_FUTURE,
    23,
    59,
    59
  );

  const blueEvents = blueCal.getEvents(windowStart, windowEnd);
  const synced = [];
  const ignored = [];

  blueEvents.forEach(function (ev) {
    const raw = (ev.getTitle() || '').trim();
    const desc = (ev.getDescription() || '').trim();
    const isAllDay = ev.isAllDayEvent();
    const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
    const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
    const rng = formatSummaryRange_(isAllDay, start, end, tz);
    const clean = buildCleanTitle_(raw, desc);
    if (clean) {
      synced.push('  ✓ ' + rng + ' | Azul: "' + raw + '" → Naranja: "' + clean + '"');
    } else {
      const reason = CONFIG.EXCLUDE_REGEX.test(raw) ? 'excluido por filtro' : 'sin unidad reconocida';
      ignored.push('  ✗ ' + rng + ' | Azul: "' + raw + '" (' + reason + ')');
    }
  });

  const orangeEvents = orangeCal.getEvents(windowStart, windowEnd);
  const orangeLines = orangeEvents.map(function (ev) {
    const isAllDay = ev.isAllDayEvent();
    const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
    const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
    return '  ● ' + formatSummaryRange_(isAllDay, start, end, tz) + ' | "' + (ev.getTitle() || '').trim() + '"';
  });

  Logger.log('=== AZUL SINCRONIZADOS (' + synced.length + ') ===\n' + (synced.join('\n') || '  (ninguno)'));
  Logger.log('=== AZUL IGNORADOS (' + ignored.length + ') ===\n' + (ignored.join('\n') || '  (ninguno)'));
  Logger.log('=== NARANJA ACTUALES EN LA WEB (' + orangeLines.length + ') ===\n' + (orangeLines.join('\n') || '  (ninguno)'));
}

/* ========================================================================== *
 *  LÓGICA DE SINCRONIZACIÓN                                                  *
 * ========================================================================== */

function runSync_(dryRun) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('Otra ejecución de sincronización ya está en curso. Omitiendo.');
    return;
  }

  try {
    const blueCal = CalendarApp.getDefaultCalendar();
    const orangeCal = CalendarApp.getCalendarById(CONFIG.ORANGE_CALENDAR_ID);

    if (!orangeCal) {
      throw new Error(
        'No se encontró el calendario Naranja (' +
          CONFIG.ORANGE_CALENDAR_ID +
          '). Verifica que estés usando la misma cuenta de Google dueña de ese calendario.'
      );
    }

    const tz = blueCal.getTimeZone() || 'America/Caracas';
    const now = new Date();
    const windowStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - CONFIG.DAYS_PAST,
      0,
      0,
      0
    );
    const windowEnd = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + CONFIG.DAYS_FUTURE,
      23,
      59,
      59
    );

    // 1. Leer eventos del calendario Azul y construir la lista deseada (títulos limpios)
    const blueEvents = blueCal.getEvents(windowStart, windowEnd);
    const desiredByKey = {}; // key -> array de objetos { title, isAllDay, start, end }

    blueEvents.forEach(function (ev) {
      const cleanTitle = buildCleanTitle_(ev.getTitle(), ev.getDescription());
      if (!cleanTitle) return;

      const isAllDay = ev.isAllDayEvent();
      const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
      const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
      const key = eventKey_(cleanTitle, isAllDay, start, end, tz);

      if (!desiredByKey[key]) desiredByKey[key] = [];
      desiredByKey[key].push({
        title: cleanTitle,
        isAllDay: isAllDay,
        start: start,
        end: end,
      });
    });

    // 2. Leer eventos actuales del calendario Naranja en la misma ventana
    const orangeEvents = orangeCal.getEvents(windowStart, windowEnd);
    const existingByKey = {}; // key -> array de CalendarEvent limpios
    const toDelete = [];

    orangeEvents.forEach(function (ev) {
      const title = (ev.getTitle() || '').trim();
      const isAllDay = ev.isAllDayEvent();
      const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
      const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
      const isClean =
        (ev.getDescription() || '').trim() === '' &&
        (ev.getLocation() || '').trim() === '';

      const key = eventKey_(title, isAllDay, start, end, tz);

      // Si tiene notas/ubicación o no existe en los deseados, se marcará para borrar/reemplazar
      if (isClean && desiredByKey[key]) {
        if (!existingByKey[key]) existingByKey[key] = [];
        existingByKey[key].push(ev);
      } else {
        toDelete.push(ev);
      }
    });

    // 3. Reconciliar 1-a-1 por clave: crear faltantes y borrar sobrantes
    let created = 0;
    let deleted = 0;
    let kept = 0;

    Object.keys(desiredByKey).forEach(function (key) {
      const wantedList = desiredByKey[key];
      const existingList = existingByKey[key] || [];
      const commonCount = Math.min(wantedList.length, existingList.length);
      kept += commonCount;

      // Si sobran duplicados en Naranja, borrarlos
      for (let i = commonCount; i < existingList.length; i++) {
        toDelete.push(existingList[i]);
      }

      // Si faltan en Naranja, crearlos
      for (let i = commonCount; i < wantedList.length; i++) {
        const item = wantedList[i];
        if (dryRun) {
          Logger.log(
            '[VISTA PREVIA · CREAR] ' +
              item.title +
              ' | ' +
              formatSummaryRange_(item.isAllDay, item.start, item.end, tz)
          );
        } else {
          createOrangeEvent_(orangeCal, item);
        }
        created++;
      }
    });

    // Borrar eventos en Naranja que ya no están en Azul (o cambiaron de fecha/título)
    toDelete.forEach(function (ev) {
      const isAllDay = ev.isAllDayEvent();
      const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
      const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
      if (dryRun) {
        Logger.log(
          '[VISTA PREVIA · BORRAR] ' +
            ev.getTitle() +
            ' | ' +
            formatSummaryRange_(isAllDay, start, end, tz)
        );
      } else {
        ev.deleteEvent();
      }
      deleted++;
    });

    if (!dryRun) {
      try {
        syncSalidasToFinanzas_(blueEvents, tz, now);
      } catch (err) {
        Logger.log('⚠ Error sincronizando gastos de salidas a Finanzas: ' + err);
      }
    }

    Logger.log(
      (dryRun ? '[VISTA PREVIA] ' : '[SYNC OK] ') +
        'Sin cambios: ' +
        kept +
        ' | Creados: ' +
        created +
        ' | Borrados: ' +
        deleted
    );
  } finally {
    lock.releaseLock();
  }
}

/* ========================================================================== *
 *  UTILIDADES                                                                *
 * ========================================================================== */

/**
 * Determina si un evento del calendario Azul corresponde a El Poblado 5H
 * y devuelve el título limpio para el calendario público Naranja (o null si se ignora).
 * También detecta si la salida incluye Starlink (en el título o en la descripción de una lancha).
 */
function buildCleanTitle_(rawTitle, rawDesc) {
  const t = (rawTitle || '').trim();
  if (!t) return null;
  if (CONFIG.EXCLUDE_REGEX.test(t)) return null;

  const d = (rawDesc || '').trim();
  const parts = [];
  if (/apto\s*5h|apartamento\s*(el\s*poblado\s*)?5h|poblado\s*5h|\breserva\s+5h\b/i.test(t)) {
    parts.push('Reserva apto 5H');
  }
  let hasBoat = false;
  if (/kichi/i.test(t)) {
    parts.push('Salida Kichi');
    hasBoat = true;
  }
  if (/yamaha|sx\s*230/i.test(t)) {
    parts.push('Salida Yamaha');
    hasBoat = true;
  }
  if (/luki\s*sea/i.test(t)) {
    parts.push('Salida Luki Sea');
    hasBoat = true;
  }
  if (/bebada/i.test(t)) {
    parts.push('Salida La Bebada');
    hasBoat = true;
  }

  const negWifiTitle = /sin\s+(starlink|wi[\s-]?fi)|no\s+starlink/i.test(t);
  const negWifiDesc = /sin\s+(starlink|wi[\s-]?fi)|no\s+starlink/i.test(d);
  const hasStarlinkTitle = !negWifiTitle && (/starlink/i.test(t) || (hasBoat && /wi[\s-]?fi/i.test(t)));
  const hasStarlinkDesc = hasBoat && !negWifiTitle && !negWifiDesc && /starlink|wi[\s-]?fi/i.test(d);
  if (hasStarlinkTitle || hasStarlinkDesc) {
    parts.push('Starlink');
  }

  return parts.length > 0 ? parts.join(' + ') : null;
}

function createOrangeEvent_(orangeCal, item) {
  if (item.isAllDay) {
    const diffDays = Math.round(
      (item.end.getTime() - item.start.getTime()) / (1000 * 60 * 60 * 24)
    );
    if (diffDays <= 1) {
      orangeCal.createAllDayEvent(item.title, item.start);
    } else {
      orangeCal.createAllDayEvent(item.title, item.start, item.end);
    }
  } else {
    orangeCal.createEvent(item.title, item.start, item.end);
  }
}

function formatDateYmd_(date, tz) {
  return Utilities.formatDate(date, tz, 'yyyy-MM-dd');
}

function eventKey_(title, isAllDay, start, end, tz) {
  if (isAllDay) {
    return [title, 'A', formatDateYmd_(start, tz), formatDateYmd_(end, tz)].join('|');
  }
  return [title, 'T', start.getTime(), end.getTime()].join('|');
}

function formatSummaryRange_(isAllDay, start, end, tz) {
  if (isAllDay) {
    return formatDateYmd_(start, tz) + ' → ' + formatDateYmd_(end, tz) + ' (todo el día)';
  }
  return (
    Utilities.formatDate(start, tz, 'yyyy-MM-dd HH:mm') +
    ' → ' +
    Utilities.formatDate(end, tz, 'yyyy-MM-dd HH:mm')
  );
}

/* ========================================================================== *
 *  GASTOS AUTOMÁTICOS POR SALIDA → FINANZAS (scheduledPayments en Firestore) *
 * ========================================================================== */

const SALIDA_COSTS = {
  kichi: { label: 'Kichi', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
  yamaha: { label: 'Yamaha', marino: 50, muelle: 10, gasolina: 25, litros: '50 L' },
  lukisea: { label: 'Luki Sea', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
  bebada: { label: 'La Bebada', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
};

/**
 * Por cada salida comercial de lancha en el calendario Azul (fecha entre SALIDA_AUTO_START y hoy),
 * suma automáticamente marino ($50), toque de muelle ($10) y gasolina ($15 Kichi/Luki Sea · $25 Yamaha)
 * en Firestore `scheduledPayments` para que aparezcan solos en la pestaña Pagos.
 */
function syncSalidasToFinanzas_(blueEvents, tz, now) {
  const todayStr = formatDateYmd_(now, tz);
  const currentHour = Number(Utilities.formatDate(now, tz, 'H'));
  const cutoffHour = Number(CONFIG.SALIDA_AUTO_CUTOFF_HOUR || 12);
  const maxDateStr =
    currentHour >= cutoffHour
      ? todayStr
      : formatDateYmd_(new Date(now.getTime() - 24 * 60 * 60 * 1000), tz);
  const props = PropertiesService.getScriptProperties();
  let processed = {};
  try {
    processed = JSON.parse(props.getProperty('FINANZAS_PROCESSED_SALIDAS') || '{}');
  } catch (_e) {
    processed = {};
  }

  let changed = false;
  blueEvents.forEach(function (ev) {
    const raw = (ev.getTitle() || '').trim();
    if (
      !raw ||
      CONFIG.EXCLUDE_REGEX.test(raw) ||
      CONFIG.PERSONAL_OUTING_REGEX.test(raw) ||
      !/salida|reserva|paseo|tour/i.test(raw)
    ) return;

    const boats = [];
    if (/kichi/i.test(raw)) boats.push('kichi');
    if (/yamaha|sx\s*230/i.test(raw)) boats.push('yamaha');
    if (/luki\s*sea/i.test(raw)) boats.push('lukisea');
    if (/bebada/i.test(raw)) boats.push('bebada');
    if (boats.length === 0) return;

    const isAllDay = ev.isAllDayEvent();
    const start = isAllDay ? ev.getAllDayStartDate() : ev.getStartTime();
    const end = isAllDay ? ev.getAllDayEndDate() : ev.getEndTime();
    const dayStrings = getEventDayStrings_(start, end, isAllDay, tz);

    dayStrings.forEach(function (dateStr) {
      if (dateStr < CONFIG.SALIDA_AUTO_START || dateStr > maxDateStr) return;

      boats.forEach(function (unit) {
        const key = dateStr + '|' + unit;
        if (processed[key]) return;
        const cfg = SALIDA_COSTS[unit];
        if (!cfg) return;

        incrementScheduledSalida_(unit, 'marino', 'Marinos pendientes — ' + cfg.label, 'Personal', cfg.marino, 'Salida ' + dateStr + ' × $' + cfg.marino);
        incrementScheduledSalida_(unit, 'muelle', 'Toques de muelle pendientes — ' + cfg.label, 'Marina/Muelle', cfg.muelle, 'Toque ' + dateStr + ' × $' + cfg.muelle);
        incrementScheduledSalida_(unit, 'gasolina', 'Gasolina por reponer — ' + cfg.label, 'Gasolina', cfg.gasolina, 'Salida ' + dateStr + ' (~' + cfg.litros + ' · $' + cfg.gasolina + ')');

        processed[key] = true;
        changed = true;
        Logger.log('⛵ Gastos de salida sumados a Pagos: ' + key);
      });
    });
  });

  if (changed) {
    props.setProperty('FINANZAS_PROCESSED_SALIDAS', JSON.stringify(processed));
  }
}

/**
 * Devuelve la lista de fechas YYYY-MM-DD que cubre un evento (soporta salidas de 1 o varios días).
 */
function getEventDayStrings_(start, end, isAllDay, tz) {
  const startYmd = formatDateYmd_(start, tz);
  const effectiveEnd = new Date(end.getTime() - (isAllDay ? 1000 : 1));
  const endYmd = formatDateYmd_(effectiveEnd, tz);
  if (!endYmd || endYmd < startYmd) return [startYmd];

  const days = [];
  const p = startYmd.split('-').map(Number);
  const cur = new Date(Date.UTC(p[0], p[1] - 1, p[2], 12, 0, 0));
  for (let i = 0; i < 31; i++) {
    const ymd = Utilities.formatDate(cur, 'UTC', 'yyyy-MM-dd');
    days.push(ymd);
    if (ymd >= endYmd) break;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

/**
 * Limpieza puntual: elimina el evento duplicado genérico "Reserva Apto 5H" del 3–6 ene 2027
 * SOLO si existe también "Apto 5H - Riccardo Santilli" en esas mismas fechas, y re-sincroniza Naranja.
 */
function limpiarDuplicadoAptoEne2027() {
  const blueCal = CalendarApp.getDefaultCalendar();
  const tz = blueCal.getTimeZone() || 'America/Caracas';
  const from = new Date('2027-01-03T00:00:00-04:00');
  const to = new Date('2027-01-07T00:00:00-04:00');
  const events = blueCal.getEvents(from, to);

  let keep = null;
  let dup = null;
  events.forEach(function (ev) {
    const t = (ev.getTitle() || '').trim();
    const s = formatDateYmd_(ev.isAllDayEvent() ? ev.getAllDayStartDate() : ev.getStartTime(), tz);
    const e = formatDateYmd_(ev.isAllDayEvent() ? ev.getAllDayEndDate() : ev.getEndTime(), tz);
    if (s === '2027-01-03' && e === '2027-01-06') {
      if (/santilli/i.test(t)) keep = ev;
      else if (/^reserva\s+apto\s*5h$/i.test(t)) dup = ev;
    }
  });

  if (!keep || !dup) {
    Logger.log('ℹ No se encontró el par duplicado esperado. keep=' + Boolean(keep) + ', dup=' + Boolean(dup));
    return;
  }

  const keepDesc = (keep.getDescription() || '').trim();
  const dupDesc = (dup.getDescription() || '').trim();
  if (!keepDesc && dupDesc) {
    keep.setDescription(dupDesc);
    Logger.log('📋 Descripción preservada en: ' + keep.getTitle());
  }

  dup.deleteEvent();
  Logger.log('🗑 Eliminado duplicado en Azul: "' + dup.getTitle() + '" (3–6 ene 2027). Conservado: "' + keep.getTitle() + '".');
  syncAzulANaranja();
}

/**
 * Crea en el calendario Azul los 3 recordatorios de cuotas Cashea por los 5 bidones (29 dic, 13 ene, 28 ene).
 * Idempotente: no duplica si ya existen. Excluido automáticamente del calendario Naranja por "Recordatorio / cuota".
 */
function crearRecordatoriosCasheaBidones() {
  const blueCal = CalendarApp.getDefaultCalendar();
  const cuotas = [
    { num: '1/3', date: '2026-12-29' },
    { num: '2/3', date: '2027-01-13' },
    { num: '3/3', date: '2027-01-28' },
  ];
  const desc =
    'Cuota Cashea por 5 bidones de gasolina ($21.50 BCV dólar):\n' +
    '• 3 bidones lanchas propias: $12.90 BCV\n' +
    '• 2 bidones La Bebada (Diego Martini): $8.60 BCV\n' +
    'Total cuota: $21.50 BCV.';

  cuotas.forEach(function (c) {
    const title = 'Recordatorio cuota ' + c.num + ' Cashea — 5 bidones ($21.50 BCV)';
    const start = new Date(c.date + 'T09:00:00-04:00');
    const end = new Date(c.date + 'T09:30:00-04:00');
    const existing = blueCal.getEventsForDay(start).some(function (ev) {
      return /cashea.*bidones/i.test(ev.getTitle() || '');
    });
    if (existing) {
      Logger.log('ℹ Ya existe recordatorio en ' + c.date + ', se omite.');
      return;
    }
    const ev = blueCal.createEvent(title, start, end, { description: desc });
    ev.addPopupReminder(60); // aviso 1 hora antes (8:00 AM)
    ev.addPopupReminder(1440); // aviso 1 día antes
    Logger.log('✅ Creado: ' + title + ' (' + c.date + ' 09:00)');
  });
}

function incrementScheduledSalida_(unit, kind, title, category, addAmount, addNote) {
  const docId = 'sp_salida_' + kind + '_' + unit;
  const base = getSyncBaseUrl_() + '/scheduledPayments/' + encodeURIComponent(docId);
  const headers = getSyncHeaders_();

  let currentTotal = 0;
  let currentPaid = 0;
  let currentStatus = 'paid';
  let currentNote = '';

  const getRes = UrlFetchApp.fetch(base, { method: 'get', headers: headers, muteHttpExceptions: true });
  if (getRes.getResponseCode() === 200) {
    const doc = JSON.parse(getRes.getContentText() || '{}');
    const f = doc.fields || {};
    currentStatus = (f.status && f.status.stringValue) || 'pending';
    currentTotal = Number((f.totalAmount && (f.totalAmount.doubleValue || f.totalAmount.integerValue)) || 0);
    currentPaid = Number((f.paidAmount && (f.paidAmount.doubleValue || f.paidAmount.integerValue)) || 0);
    currentNote = (f.note && f.note.stringValue) || '';
  }

  // Si ya estaba pagado (o no existía), arranca un acumulador nuevo; si seguía pendiente, se suma encima.
  const isFresh = currentStatus === 'paid' || currentTotal <= 0;
  const nextTotal = Math.round(((isFresh ? 0 : currentTotal) + addAmount) * 100) / 100;
  const nextPaid = isFresh ? 0 : currentPaid;
  const nextNote = isFresh || !currentNote ? addNote : currentNote + ' · ' + addNote;
  const nowIso = new Date().toISOString();

  const fields = {
    title: { stringValue: title },
    totalAmount: { doubleValue: nextTotal },
    paidAmount: { doubleValue: nextPaid },
    status: { stringValue: 'pending' },
    priority: { stringValue: 'alta' },
    dueDate: { nullValue: null },
    category: { stringValue: category },
    scope: { stringValue: 'individual' },
    unit: { stringValue: unit },
    monthly: { booleanValue: false },
    salidaKind: { stringValue: kind },
    note: { stringValue: nextNote },
    createdAt: { timestampValue: nowIso },
    updatedAt: { timestampValue: nowIso },
  };
  if (isFresh) {
    fields.createdAt = { timestampValue: nowIso };
  }

  const patchRes = UrlFetchApp.fetch(base, {
    method: 'patch',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  });
  const code = patchRes.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('Firestore PATCH ' + docId + ' HTTP ' + code);
  }
}

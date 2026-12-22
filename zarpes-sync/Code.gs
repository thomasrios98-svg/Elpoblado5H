/**
 * El Poblado 5H — Sincronización automática de Zarpes INEA (Gmail → Finanzas)
 * ============================================================================
 * Instalar UNA SOLA VEZ en https://script.google.com con la cuenta elpoblado5h@gmail.com:
 *  1. Crea un proyecto nuevo llamado "El Poblado 5H - Sync Zarpes".
 *  2. Pega este código completo en Código.gs y guarda (Cmd/Ctrl + S).
 *  3. Selecciona "activarZarpesSync" arriba y dale ▶ Ejecutar.
 *  4. Acepta los permisos (Gmail, Drive, Docs y conexión externa).
 *
 * Qué hace automáticamente cada 15 minutos:
 *  - Lee los correos de info@zarpes.com.ve ("Permiso de Zarpe Aprobado" con PDF solicitud.pdf).
 *  - Extrae fecha, hora, lancha (Kichi, Yamaha/HIG OUTPUT, Luki Sea, La Bebada),
 *    capitán/marino (Richard, Ronny, Franklin, Kelvin) y marinero/cliente.
 *  - Si aparece Thomas Ríos o Nelson Ríos como marinero/pasajero, lo marca como "personal" ($0).
 *  - Cuando llega "Zarpe Cerrado - ADKN-...", marca zarpeClosed = true en Finanzas.
 *  - Nunca sobrescribe un zarpe que ya editaste o marcaste pagado en la web.
 */

const ZARPES_CONFIG = {
  FIREBASE_PROJECT_ID: 'elpoblado5h-finanzaz',
  MARINO_FEE_USD: 50,
  LOOKBACK_DAYS: 14,
  START_DATE: '2026-12-14', // Desde el lunes 14 dic (los anteriores ya fueron liquidados)
};

function activarZarpesSync() {
  desactivarZarpesSync();
  // Referencias para que Apps Script solicite los permisos de Drive y Docs en un solo paso.
  DriveApp.getRootFolder().getName();
  ScriptApp.newTrigger('syncZarpesGmail')
    .timeBased()
    .everyMinutes(15)
    .create();
  Logger.log('✅ Trigger cada 15 min instalado en ' + Session.getEffectiveUser().getEmail());
  syncZarpesGmail();
}

function desactivarZarpesSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncZarpesGmail') ScriptApp.deleteTrigger(t);
  });
}

function syncZarpesGmail() {
  const closedSet = fetchClosedPermits_();
  const query =
    'from:info@zarpes.com.ve subject:"Permiso de Zarpe Aprobado" has:attachment newer_than:' +
    ZARPES_CONFIG.LOOKBACK_DAYS +
    'd';
  const threads = GmailApp.search(query, 0, 40);
  let created = 0;
  let updatedClosed = 0;

  threads.forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      const subj = msg.getSubject() || '';
      const pm = subj.match(/([A-Z]{2,6}-\d{6}-\d+)/);
      if (!pm) return;
      const permitNo = pm[1];
      const isClosed = Boolean(closedSet[permitNo]);

      const existing = getFirestoreZarpe_(permitNo);
      if (existing) {
        // Si ya existe, solo actualizamos zarpeClosed si acaba de llegar el correo de cierre.
        if (isClosed && !(existing.fields && existing.fields.zarpeClosed && existing.fields.zarpeClosed.booleanValue)) {
          patchFirestoreZarpeClosed_(permitNo, true);
          updatedClosed++;
        }
        return;
      }

      const pdfAtt = msg.getAttachments().find(function (a) {
        return /\.pdf$/i.test(a.getName() || '') || /pdf/i.test(a.getContentType() || '');
      });
      if (!pdfAtt) return;

      const text = extractTextFromPdfBlob_(pdfAtt.copyBlob());
      if (!text) return;

      const parsed = parseZarpePdfText_(text, permitNo, isClosed);
      if (!parsed || parsed.date < ZARPES_CONFIG.START_DATE) return;

      writeFirestoreZarpe_(parsed);
      created++;
      Logger.log('⚓ Zarpe guardado: ' + parsed.date + ' | ' + parsed.unit + ' | ' + parsed.captain + ' (' + permitNo + ')');
    });
  });

  Logger.log('[ZARPES SYNC OK] Nuevos: ' + created + ' | Cerrados actualizados: ' + updatedClosed);
}

function fetchClosedPermits_() {
  const closed = {};
  const q = 'from:info@zarpes.com.ve subject:"Zarpe Cerrado" newer_than:' + ZARPES_CONFIG.LOOKBACK_DAYS + 'd';
  GmailApp.search(q, 0, 50).forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      const m = (msg.getSubject() || '').match(/([A-Z]{2,6}-\d{6}-\d+)/);
      if (m) closed[m[1]] = true;
    });
  });
  return closed;
}

function extractTextFromPdfBlob_(blob) {
  const boundary = '-------zarpePdfBoundary314159';
  const meta = JSON.stringify({
    name: 'tmp_zarpe_' + Date.now(),
    mimeType: 'application/vnd.google-apps.document',
  });
  const head = Utilities.newBlob(
    '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    meta + '\r\n--' + boundary + '\r\nContent-Type: application/pdf\r\n\r\n'
  ).getBytes();
  const tail = Utilities.newBlob('\r\n--' + boundary + '--').getBytes();
  const payload = head.concat(blob.getBytes()).concat(tail);

  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'post',
    contentType: 'multipart/related; boundary=' + boundary,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: payload,
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) {
    Logger.log('⚠ Error convirtiendo PDF: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
    return '';
  }
  const file = JSON.parse(res.getContentText() || '{}');
  if (!file.id) return '';
  try {
    return DocumentApp.openById(file.id).getBody().getText() || '';
  } finally {
    try {
      DriveApp.getFileById(file.id).setTrashed(true);
    } catch (_e) {}
  }
}

function normalizeBoatUnit_(boatRaw) {
  const s = (boatRaw || '').toLowerCase();
  if (/kichi/.test(s)) return 'kichi';
  if (/hig\s*output|high\s*output|yamaha|sx\s*230/.test(s)) return 'yamaha';
  if (/luki\s*sea/.test(s)) return 'lukisea';
  if (/bebada/.test(s)) return 'bebada';
  return 'kichi';
}

function normalizeCaptainName_(capRaw) {
  const s = (capRaw || '').replace(/\s+/g, ' ').trim();
  if (/richard/i.test(s)) return 'Richard';
  if (/ronny|rony/i.test(s)) return 'Ronny';
  if (/franklin|frankin/i.test(s)) return 'Franklin';
  if (/kelvin/i.test(s)) return 'Kelvin';
  const parts = s.split(' ').slice(0, 2);
  return parts
    .map(function (w) {
      return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '';
    })
    .join(' ') || 'Otro';
}

function parseZarpePdfText_(text, permitNo, isClosed) {
  const boatM = text.match(/El Buque\s+([^,]+)/i);
  const capM = text.match(/mando del Capit[aá]n\s+([^,]+)/i);
  const dateM = text.match(/a partir del\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}:\d{2})/i);
  const marinaM = text.match(/procedente de\s+([^\n]+?)\s+ubicado/i);
  const marineroM = text.match(/marinero\s+([^\n]+?)\s+[VE]-\d+/i);

  if (!dateM) return null;
  const date = dateM[3] + '-' + dateM[2] + '-' + dateM[1];
  const departureTime = dateM[4];
  const boatRaw = boatM ? boatM[1].trim() : '';
  const unit = normalizeBoatUnit_(boatRaw);
  const captainFull = capM ? capM[1].replace(/\s+/g, ' ').trim() : '';
  const captain = normalizeCaptainName_(captainFull);
  const clientName = marineroM ? marineroM[1].replace(/\s+/g, ' ').trim() : '';
  const marina = marinaM ? marinaM[1].replace(/\s+/g, ' ').trim() : '';

  const isPersonal = /thomas\s+ernesto\s+rios|nelson\s+rios/i.test(clientName);

  return {
    id: permitNo,
    permitNo: permitNo,
    date: date,
    departureTime: departureTime,
    unit: unit,
    boatRaw: boatRaw,
    captain: captain,
    captainFull: captainFull,
    clientName: clientName,
    marina: marina,
    marinoFee: ZARPES_CONFIG.MARINO_FEE_USD,
    zarpeClosed: isClosed,
    payStatus: isPersonal ? 'personal' : 'pending',
  };
}

function getSyncBaseUrl_() {
  const prop = PropertiesService.getScriptProperties().getProperty('SYNC_BRIDGE_URL');
  return String(prop || 'https://elpoblado5h-finanzaz.web.app/api/sync').replace(/\/+$/, '');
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

function firestoreZarpeUrl_(id) {
  return getSyncBaseUrl_() + '/zarpes/' + encodeURIComponent(id);
}

function getFirestoreZarpe_(id) {
  const res = UrlFetchApp.fetch(firestoreZarpeUrl_(id), {
    method: 'get',
    headers: getSyncHeaders_(),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) return null;
  return JSON.parse(res.getContentText() || '{}');
}

function patchFirestoreZarpeClosed_(id, closed) {
  const nowIso = new Date().toISOString();
  UrlFetchApp.fetch(firestoreZarpeUrl_(id) + '?updateMask.fieldPaths=zarpeClosed&updateMask.fieldPaths=updatedAt', {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({
      fields: {
        zarpeClosed: { booleanValue: Boolean(closed) },
        updatedAt: { timestampValue: nowIso },
      },
    }),
    muteHttpExceptions: true,
  });
}

function writeFirestoreZarpe_(z) {
  const nowIso = new Date().toISOString();
  const res = UrlFetchApp.fetch(firestoreZarpeUrl_(z.id), {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({
      fields: {
        permitNo: { stringValue: z.permitNo },
        date: { stringValue: z.date },
        departureTime: { stringValue: z.departureTime },
        unit: { stringValue: z.unit },
        boatRaw: { stringValue: z.boatRaw },
        captain: { stringValue: z.captain },
        captainFull: { stringValue: z.captainFull },
        clientName: { stringValue: z.clientName },
        marina: { stringValue: z.marina },
        marinoFee: { doubleValue: z.marinoFee },
        zarpeClosed: { booleanValue: Boolean(z.zarpeClosed) },
        payStatus: { stringValue: z.payStatus },
        createdAt: { timestampValue: nowIso },
        updatedAt: { timestampValue: nowIso },
      },
    }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) {
    Logger.log('⚠ Error guardando zarpe ' + z.id + ': ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  }
}

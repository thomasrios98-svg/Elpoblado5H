/**
 * El Poblado 5H — Sincronización automática de alertas bancarias (Chase + Bank of America)
 * -----------------------------------------------------------------------------------------
 * Cuenta de Google donde se instala: thomasrios98@gmail.com
 * Lee correos de alertas de Zelle / débitos de Chase y Bank of America de los últimos 14 días
 * y los guarda en Firestore (`bankAlerts/{msgId}`) para revisarlos en:
 *   https://elpoblado5h-finanzaz.web.app/#/saldos
 *
 * Instalación (1 sola vez):
 *   1. Abre https://script.google.com con la cuenta thomasrios98@gmail.com
 *   2. Nuevo proyecto -> nómbralo "El Poblado 5H - Alertas Bancos"
 *   3. Pega este código completo y guarda (Cmd+S).
 *   4. Selecciona arriba la función `activarAlertasBancarias` y dale Ejecutar.
 *   5. Autoriza los permisos (Gmail solo lectura + conexión a Firestore).
 *   ¡Listo! Se ejecuta automático cada 15 minutos.
 */

const DEFAULT_SYNC_BRIDGE_URL = 'https://elpoblado5h-finanzaz.web.app/api/sync';

function getSyncBaseUrl_() {
  const prop = PropertiesService.getScriptProperties().getProperty('SYNC_BRIDGE_URL');
  return String(prop || DEFAULT_SYNC_BRIDGE_URL).replace(/\/+$/, '');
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

function activarAlertasBancarias() {
  // Elimina triggers previos de esta función para no duplicar
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'sincronizarAlertasBancarias') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('sincronizarAlertasBancarias').timeBased().everyMinutes(15).create();
  const res = sincronizarAlertasBancarias();
  Logger.log('✅ Alertas bancarias activadas (cada 15 min). Resultado inicial: ' + JSON.stringify(res));
}

function sincronizarAlertasBancarias() {
  const query =
    'newer_than:14d (from:ealerts.bankofamerica.com OR from:no.reply.alerts@chase.com)';
  const threads = GmailApp.search(query, 0, 50);

  let parsedCount = 0;
  let createdCount = 0;
  let skippedCount = 0;

  for (let t = 0; t < threads.length; t++) {
    const messages = threads[t].getMessages();
    for (let m = 0; m < messages.length; m++) {
      const msg = messages[m];
      const parsed = parseBankEmail_(msg);
      if (!parsed) continue;
      parsedCount++;

      // No sobrescribir si ya existe en Firestore (respeta estado dismissed/recorded)
      if (docExists_('bankAlerts', parsed.id)) {
        skippedCount++;
        continue;
      }

      upsertBankAlert_(parsed);
      createdCount++;
    }
  }

  const summary = { threads: threads.length, parsed: parsedCount, created: createdCount, skipped: skippedCount };
  Logger.log('Resumen sync bancos: ' + JSON.stringify(summary));
  return summary;
}

function parseBankEmail_(msg) {
  const from = String(msg.getFrom() || '').toLowerCase();
  const subject = String(msg.getSubject() || '').trim();
  const body = cleanText_(msg.getPlainBody() || msg.getBody() || '');
  const msgDate = msg.getDate();
  const dateStr = Utilities.formatDate(msgDate, 'America/Caracas', 'yyyy-MM-dd');
  const id = 'mail_' + msg.getId();

  // ---------------- BANK OF AMERICA ----------------
  if (from.indexOf('bankofamerica.com') !== -1) {
    // 1) Zelle enviado (ES): "El pago de Zelle® de $22.00 a DEL CALOR AL SABOR LLC ha sido enviado"
    let m = subject.match(/pago de Zelle[®]?\s+de\s+\$([\d,]+\.\d{2})\s+a\s+(.+?)\s+ha sido enviado/i);
    if (m) {
      const acctMatch = body.match(/cuenta que termina en\s+(\d{4})/i);
      const last4 = acctMatch ? acctMatch[1] : '';
      return {
        id: id,
        bank: 'bofa',
        accountHint: last4 === '4962' ? 'bofa4962' : last4 === '6614' ? 'bofa6614' : last4 ? 'bofa_' + last4 : 'bofa',
        accountLabel: last4 ? 'BofA ' + last4 : 'BofA',
        direction: 'out',
        amount: parseAmount_(m[1]),
        counterparty: m[2].trim(),
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    // 2) Zelle enviado (EN): "Your Zelle® payment of $22.00 to ... has been sent"
    m = subject.match(/Zelle[®]?\s+payment\s+of\s+\$([\d,]+\.\d{2})\s+to\s+(.+?)\s+(?:has been sent|was sent)/i);
    if (m) {
      const acctMatch = body.match(/account ending in\s+(\d{4})/i);
      const last4 = acctMatch ? acctMatch[1] : '';
      return {
        id: id,
        bank: 'bofa',
        accountHint: last4 === '4962' ? 'bofa4962' : last4 === '6614' ? 'bofa6614' : 'bofa',
        accountLabel: last4 ? 'BofA ' + last4 : 'BofA',
        direction: 'out',
        amount: parseAmount_(m[1]),
        counterparty: m[2].trim(),
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    // 3) Zelle recibido (ES): "Thomas Rios le envió $63.00"
    m = subject.match(/^(.+?)\s+le envi[óo]\s+\$([\d,]+\.\d{2})/i);
    if (m) {
      return {
        id: id,
        bank: 'bofa',
        accountHint: 'bofa',
        accountLabel: 'BofA',
        direction: 'in',
        amount: parseAmount_(m[2]),
        counterparty: m[1].trim(),
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    // 4) Zelle recibido (EN): "John Doe sent you $63.00"
    m = subject.match(/^(.+?)\s+sent you\s+\$([\d,]+\.\d{2})/i);
    if (m) {
      return {
        id: id,
        bank: 'bofa',
        accountHint: 'bofa',
        accountLabel: 'BofA',
        direction: 'in',
        amount: parseAmount_(m[2]),
        counterparty: m[1].trim(),
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    return null;
  }

  // ---------------- CHASE ----------------
  if (from.indexOf('chase.com') !== -1) {
    // 1) Zelle recibido (ES): Subject "Recibiste dinero con Zelle®"
    if (/recibiste dinero con zelle/i.test(subject) || /you received money with zelle/i.test(subject)) {
      const amtMatch = body.match(/(?:Cantidad|Amount)\s*\$([\d,]+\.\d{2})/i) || body.match(/\$([\d,]+\.\d{2})/);
      if (!amtMatch) return null;
      const senderMatch =
        body.match(/Pago de Zelle\s*[®]?\s+(.+?)\s+te envi[óo]\s+dinero/i) ||
        body.match(/(.+?)\s+sent you\s+(?:money|\$)/i);
      const counterparty = senderMatch ? senderMatch[1].trim().slice(0, 60) : 'Zelle recibido';
      return {
        id: id,
        bank: 'chase',
        accountHint: 'chase_ops',
        accountLabel: 'Chase',
        direction: 'in',
        amount: parseAmount_(amtMatch[1]),
        counterparty: counterparty,
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    // 2) Zelle enviado (ES / EN)
    if (/enviaste dinero con zelle/i.test(subject) || /you sent money with zelle/i.test(subject) || /tu pago con zelle/i.test(subject)) {
      const amtMatch = body.match(/(?:Cantidad|Amount)\s*\$([\d,]+\.\d{2})/i) || body.match(/\$([\d,]+\.\d{2})/);
      if (!amtMatch) return null;
      const toMatch =
        body.match(/(?:Para|To|Destinatario)\s+([A-Za-z0-9 .,&'-]{2,50})/i) ||
        body.match(/enviaste\s+\$[\d,.]+\s+a\s+([A-Za-z0-9 .,&'-]{2,50})/i);
      return {
        id: id,
        bank: 'chase',
        accountHint: 'chase_ops',
        accountLabel: 'Chase',
        direction: 'out',
        amount: parseAmount_(amtMatch[1]),
        counterparty: toMatch ? toMatch[1].trim() : 'Zelle enviado',
        channel: 'Zelle',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }

    // 3) Transacción con tarjeta / débito (ES / EN)
    if (/transacci[óo]n|debit card|tarjeta de d[ée]bito|made a.*transaction|cargo de/i.test(subject)) {
      const amtMatch = subject.match(/\$([\d,]+\.\d{2})/) || body.match(/\$([\d,]+\.\d{2})/);
      if (!amtMatch) return null;
      const merchantMatch = body.match(/(?:en|at|Comercio|Merchant)\s+([A-Za-z0-9 .,&'*-]{2,50})/i);
      return {
        id: id,
        bank: 'chase',
        accountHint: 'chase_ops',
        accountLabel: 'Chase',
        direction: 'out',
        amount: parseAmount_(amtMatch[1]),
        counterparty: merchantMatch ? merchantMatch[1].trim() : subject.slice(0, 50),
        channel: 'Tarjeta/Débito',
        date: dateStr,
        emailTs: msgDate.getTime(),
        subject: subject,
        status: 'new',
      };
    }
  }

  return null;
}

function parseAmount_(str) {
  return Math.round(Number(String(str || '0').replace(/,/g, '')) * 100) / 100;
}

function cleanText_(htmlOrText) {
  return String(htmlOrText || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&aacute;/gi, 'á')
    .replace(/&eacute;/gi, 'é')
    .replace(/&iacute;/gi, 'í')
    .replace(/&uacute;/gi, 'ú')
    .replace(/&ntilde;/gi, 'ñ')
    .replace(/&reg;/gi, '®')
    .replace(/\s+/g, ' ')
    .trim();
}

function docExists_(col, id) {
  const url = getSyncBaseUrl_() + '/' + col + '/' + encodeURIComponent(id);
  const res = UrlFetchApp.fetch(url, { method: 'get', headers: getSyncHeaders_(), muteHttpExceptions: true });
  return res.getResponseCode() === 200;
}

function upsertBankAlert_(a) {
  const url = getSyncBaseUrl_() + '/bankAlerts/' + encodeURIComponent(a.id);
  const fields = {
    bank: { stringValue: a.bank },
    accountHint: { stringValue: a.accountHint || a.bank },
    accountLabel: { stringValue: a.accountLabel || a.bank },
    direction: { stringValue: a.direction },
    amount: { doubleValue: a.amount },
    counterparty: { stringValue: a.counterparty || '' },
    channel: { stringValue: a.channel || 'Zelle' },
    date: { stringValue: a.date },
    emailTs: { integerValue: String(a.emailTs || Date.now()) },
    subject: { stringValue: a.subject || '' },
    status: { stringValue: a.status || 'new' },
    createdAt: { timestampValue: new Date().toISOString() },
  };
  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    headers: getSyncHeaders_(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('Firestore error ' + code + ': ' + res.getContentText());
  }
}

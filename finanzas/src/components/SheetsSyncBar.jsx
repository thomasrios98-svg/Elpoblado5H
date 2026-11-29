import { useState } from 'react';
import { useData } from '../context/DataContext';

function formatSyncTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

export default function SheetsSyncBar() {
  const { sheetsSync, syncAllToSheet, saveSheetsConfig, resetSheetsConfig, testSheetsWebhook } = useData();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState(sheetsSync.url || '');
  const [secret, setSecret] = useState(sheetsSync.secret || '');
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  function openPanel() {
    setUrl(sheetsSync.url || '');
    setSecret(sheetsSync.secret || '');
    setFeedback(null);
    setOpen((v) => !v);
  }

  async function handleTest() {
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setFeedback({ type: 'warn', text: 'Pega primero la URL de la Web App de Apps Script (/exec).' });
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const res = await testSheetsWebhook({ url: cleanUrl, secret: secret.trim() });
      setFeedback({
        type: 'ok',
        text: `Conexión exitosa con la hoja "${res.sheet}" (${res.rows} fila${res.rows !== 1 ? 's' : ''}).`,
      });
    } catch (err) {
      setFeedback({ type: 'warn', text: err?.message || 'No se pudo conectar con el webhook.' });
    } finally {
      setTesting(false);
    }
  }

  function handleSave(e) {
    e.preventDefault();
    saveSheetsConfig({ url: url.trim(), secret: secret.trim() });
    setFeedback({
      type: 'ok',
      text: url.trim()
        ? 'Webhook guardado en este navegador. Pulsa "Sincronizar todo" para enviar los movimientos existentes.'
        : 'Configuración local eliminada.',
    });
  }

  function handleReset() {
    const next = resetSheetsConfig();
    setUrl(next.url || '');
    setSecret(next.secret || '');
    setFeedback({ type: 'ok', text: 'Se restauró la configuración del entorno (.env).' });
  }

  async function handleSyncAll() {
    setFeedback(null);
    const res = await syncAllToSheet();
    if (res?.ok) {
      setFeedback({
        type: 'ok',
        text: `Google Sheets actualizado (${res.count} movimiento${res.count !== 1 ? 's' : ''}).`,
      });
    }
  }

  const badgeClass = !sheetsSync.configured
    ? 'general'
    : sheetsSync.status === 'error'
      ? 'expense'
      : sheetsSync.status === 'syncing'
        ? 'recurring'
        : 'income';

  const badgeText = !sheetsSync.configured
    ? 'Sin configurar'
    : sheetsSync.status === 'error'
      ? 'Error de sync'
      : sheetsSync.status === 'syncing'
        ? 'Sincronizando…'
        : 'Conectado';

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
          <strong>Google Sheets</strong>
          <span className={`badge ${badgeClass}`}>{badgeText}</span>
          {sheetsSync.configured && sheetsSync.lastSyncedAt && (
            <span className="text-muted">Último envío: {formatSyncTime(sheetsSync.lastSyncedAt)}</span>
          )}
          {!sheetsSync.configured && (
            <span className="text-muted">Conecta tu Web App de Apps Script para sincronizar en tiempo real.</span>
          )}
        </div>

        <div className="btn-row">
          {sheetsSync.configured && (
            <button
              type="button"
              className="btn secondary small"
              disabled={sheetsSync.status === 'syncing'}
              onClick={handleSyncAll}
            >
              {sheetsSync.status === 'syncing' ? 'Sincronizando…' : 'Sincronizar todo'}
            </button>
          )}
          <button type="button" className="btn secondary small" onClick={openPanel}>
            {open ? 'Cerrar' : sheetsSync.configured ? 'Configurar' : 'Configurar webhook'}
          </button>
        </div>
      </div>

      {sheetsSync.error && (
        <div className="rep-note warn" style={{ marginTop: 10 }}>
          {sheetsSync.error}
        </div>
      )}

      {feedback && (
        <div className={`rep-note ${feedback.type}`} style={{ marginTop: 10 }}>
          {feedback.text}
        </div>
      )}

      {open && (
        <form onSubmit={handleSave} style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
          <div className="form-grid">
            <div className="field" style={{ gridColumn: '1 / -1' }}>
              <label>URL de Web App de Google Apps Script</label>
              <input
                type="text"
                placeholder="https://script.google.com/macros/s/.../exec"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </div>
            <div className="field" style={{ gridColumn: '1 / -1' }}>
              <label>Token secreto (opcional, igual a WEBHOOK_SECRET en Code.gs)</label>
              <input
                type="text"
                placeholder="Déjalo vacío si no configuraste WEBHOOK_SECRET"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </div>
          </div>

          <div className="btn-row" style={{ marginTop: 10 }}>
            <button type="submit" className="btn small">
              Guardar
            </button>
            <button type="button" className="btn secondary small" disabled={testing} onClick={handleTest}>
              {testing ? 'Probando…' : 'Probar conexión'}
            </button>
            {sheetsSync.source === 'local' && sheetsSync.hasEnv && (
              <button type="button" className="btn secondary small" onClick={handleReset}>
                Usar .env
              </button>
            )}
          </div>

          <p className="text-muted" style={{ fontSize: 12, marginBottom: 0, marginTop: 10 }}>
            Guardar aquí aplica a este navegador. Para dejarlo fijo en todos los dispositivos al desplegar, pon{' '}
            <code>VITE_SHEETS_WEBHOOK_URL</code> (y opcionalmente <code>VITE_SHEETS_WEBHOOK_SECRET</code>) en{' '}
            <code>finanzas/.env</code> y vuelve a desplegar.
          </p>
        </form>
      )}
    </div>
  );
}

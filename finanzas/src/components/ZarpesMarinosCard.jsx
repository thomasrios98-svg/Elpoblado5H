import { useMemo, useState } from 'react';
import { useData } from '../context/DataContext';
import { PAYMENT_METHODS, UNIT_LABELS } from '../lib/constants';
import { formatDate, formatMoney, todayISO } from '../lib/format';

const KNOWN_CAPTAINS = ['Richard', 'Ronny', 'Franklin', 'Kelvin', 'Otro'];
const r2 = (v) => Math.round(v * 100) / 100;

export default function ZarpesMarinosCard() {
  const { zarpes, scheduledPayments, updateZarpe, addMovement, updateScheduledPayment } = useData();
  const [payingCaptain, setPayingCaptain] = useState(null);
  const [payForm, setPayForm] = useState({ method: 'efectivo', amount: '', date: todayISO(), note: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const { pendingByCaptain, totalPendingAmount, totalPendingCount, history } = useMemo(() => {
    const map = new Map();
    const hist = [];
    let sum = 0;
    let cnt = 0;
    for (const z of zarpes || []) {
      if (z.payStatus === 'pending') {
        const cap = z.captain || 'Sin asignar';
        if (!map.has(cap)) map.set(cap, []);
        map.get(cap).push(z);
        sum = r2(sum + Number(z.marinoFee || 50));
        cnt++;
      } else {
        hist.push(z);
      }
    }
    const groups = [...map.entries()]
      .map(([captain, items]) => {
        const sorted = items.slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        const total = r2(sorted.reduce((s, z) => s + Number(z.marinoFee || 50), 0));
        return { captain, items: sorted, total };
      })
      .sort((a, b) => b.total - a.total || a.captain.localeCompare(b.captain));
    return {
      pendingByCaptain: groups,
      totalPendingAmount: sum,
      totalPendingCount: cnt,
      history: hist.slice(0, 12),
    };
  }, [zarpes]);

  function openPay(group) {
    setPayingCaptain(group.captain);
    setPayForm({
      method: 'efectivo',
      amount: group.total.toFixed(2),
      date: todayISO(),
      note: '',
    });
    setMsg('');
  }

  async function handleSwapCaptain(z, newCaptain) {
    if (!newCaptain || newCaptain === z.captain) return;
    await updateZarpe(z.id, { captain: newCaptain });
    setMsg(`Zarpe ${formatDate(z.date)} (${UNIT_LABELS[z.unit] || z.unit}) reasignado a ${newCaptain}.`);
  }

  async function handleSetStatus(z, payStatus) {
    await updateZarpe(z.id, { payStatus });
    // Si se marca como personal o cancelada, descontamos $50 de sp_salida_marino_<unit> si estaba sumado.
    if (payStatus === 'personal' || payStatus === 'cancelled') {
      const sp = scheduledPayments.find((p) => p.id === `sp_salida_marino_${z.unit}` && p.status !== 'paid');
      if (sp) {
        const nextTotal = r2(Math.max(0, Number(sp.totalAmount || 0) - Number(z.marinoFee || 50)));
        if (nextTotal <= Number(sp.paidAmount || 0)) {
          await updateScheduledPayment(sp.id, { totalAmount: Math.max(nextTotal, Number(sp.paidAmount || 0)) || 50, paidAmount: Math.max(nextTotal, Number(sp.paidAmount || 0)) || 50, status: 'paid' });
        } else {
          await updateScheduledPayment(sp.id, { totalAmount: nextTotal });
        }
      }
    }
    setMsg(
      payStatus === 'personal'
        ? `Salida ${formatDate(z.date)} marcada como uso personal ($0).`
        : payStatus === 'cancelled'
          ? `Salida ${formatDate(z.date)} marcada como cancelada ($0).`
          : `Salida ${formatDate(z.date)} reabierta como pendiente.`
    );
  }

  async function handleConfirmPay(e, group) {
    e.preventDefault();
    const realTotal = r2(Number(payForm.amount));
    if (!(realTotal > 0) || busy) return;
    setBusy(true);
    setMsg('');
    try {
      // Agrupamos por lancha para que la rentabilidad de cada lancha reciba su parte exacta
      const byUnit = new Map();
      for (const z of group.items) {
        const u = z.unit || 'kichi';
        if (!byUnit.has(u)) byUnit.set(u, []);
        byUnit.get(u).push(z);
      }

      const nominalTotal = group.total || group.items.length * 50;
      let remReal = realTotal;
      const entries = [...byUnit.entries()];

      for (let i = 0; i < entries.length; i++) {
        const [unit, list] = entries[i];
        const unitNominal = r2(list.reduce((s, z) => s + Number(z.marinoFee || 50), 0));
        const unitReal = i === entries.length - 1 ? r2(remReal) : r2((realTotal * unitNominal) / nominalTotal);
        remReal = r2(remReal - unitReal);
        const datesStr = list.map((z) => formatDate(z.date)).join(', ');
        const unitLabel = UNIT_LABELS[unit] || unit;

        await addMovement({
          type: 'expense',
          date: payForm.date || todayISO(),
          amount: unitReal,
          method: payForm.method,
          category: 'Personal',
          scope: 'individual',
          unit,
          description: `Pago a ${group.captain} (marino) — ${list.length} salida${list.length === 1 ? '' : 's'} ${unitLabel} (${datesStr})`,
          note: payForm.note.trim() || `Liquidado desde Zarpes INEA (${list.map((z) => z.permitNo || z.id).join(', ')}).`,
        });

        // Descontar del acumulador sp_salida_marino_<unit> si está pendiente
        const sp = scheduledPayments.find((p) => p.id === `sp_salida_marino_${unit}` && p.status !== 'paid');
        if (sp) {
          const nextPaid = r2(Number(sp.paidAmount || 0) + unitNominal);
          const done = nextPaid >= Number(sp.totalAmount || 0) - 0.005;
          await updateScheduledPayment(sp.id, {
            paidAmount: done ? Number(sp.totalAmount || 0) : nextPaid,
            status: done ? 'paid' : 'pending',
          });
        }
      }

      for (const z of group.items) {
        await updateZarpe(z.id, { payStatus: 'paid', paidDate: payForm.date || todayISO(), paidMethod: payForm.method });
      }

      setPayingCaptain(null);
      setMsg(`Pagado ${formatMoney(realTotal)} a ${group.captain} (${group.items.length} salida${group.items.length === 1 ? '' : 's'}).`);
    } catch (err) {
      setMsg('No se pudo registrar el pago: ' + (err?.message || String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <span>⚓ Marinos por pagar (desde Zarpes INEA)</span>
        {totalPendingCount > 0 && (
          <strong style={{ color: 'var(--expense)' }}>
            {totalPendingCount} salida{totalPendingCount === 1 ? '' : 's'} · {formatMoney(totalPendingAmount)}
          </strong>
        )}
      </div>
      <p className="text-muted" style={{ fontSize: 13, marginTop: -4 }}>
        Se llena automático leyendo los PDFs de zarpes en <code>elpoblado5h@gmail.com</code>. Si en un zarpe salieron invertidos, cambia el marino en 1 clic.
      </p>

      {msg && (
        <div className="rep-note ok" style={{ marginBottom: 10 }}>
          {msg}
        </div>
      )}

      {pendingByCaptain.length === 0 ? (
        <div className="empty-state" style={{ padding: '14px 10px' }}>
          No hay salidas pendientes de pago en Zarpes. Cada vez que llegue un zarpe aprobado a <code>elpoblado5h@gmail.com</code> aparecerá aquí solo.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {pendingByCaptain.map((group) => (
            <div
              key={group.captain}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: 12,
                background: 'var(--bg-soft, #f8fafc)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div>
                  <strong style={{ fontSize: 15 }}>{group.captain}</strong>{' '}
                  <span className="text-muted" style={{ fontSize: 13 }}>
                    · {group.items.length} salida{group.items.length === 1 ? '' : 's'} · <strong>{formatMoney(group.total)}</strong>
                  </span>
                </div>
                {payingCaptain !== group.captain && (
                  <button type="button" className="btn small" onClick={() => openPay(group)}>
                    Pagar a {group.captain} ({formatMoney(group.total)})
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {group.items.map((z) => (
                  <div
                    key={z.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                      padding: '6px 8px',
                      background: '#fff',
                      borderRadius: 6,
                      border: '1px solid var(--border)',
                      fontSize: 13,
                    }}
                  >
                    <div>
                      <strong>{formatDate(z.date)}</strong> · {UNIT_LABELS[z.unit] || z.unit}
                      {z.clientName ? <span className="text-muted"> — {z.clientName}</span> : null}{' '}
                      <span className={'badge ' + (z.zarpeClosed ? 'income' : 'general')} style={{ fontSize: 11, marginLeft: 4 }}>
                        {z.zarpeClosed ? 'Cerrado ✓' : 'Aprobado'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        aria-label="Cambiar marino"
                        value={KNOWN_CAPTAINS.includes(z.captain) ? z.captain : 'Otro'}
                        onChange={(e) => handleSwapCaptain(z, e.target.value)}
                        style={{ padding: '3px 6px', fontSize: 12, borderRadius: 6 }}
                      >
                        {KNOWN_CAPTAINS.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn secondary small"
                        style={{ padding: '3px 8px', fontSize: 11 }}
                        onClick={() => handleSetStatus(z, 'personal')}
                      >
                        Personal
                      </button>
                      <button
                        type="button"
                        className="btn secondary small"
                        style={{ padding: '3px 8px', fontSize: 11 }}
                        onClick={() => handleSetStatus(z, 'cancelled')}
                      >
                        Cancelada
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {payingCaptain === group.captain && (
                <form onSubmit={(e) => handleConfirmPay(e, group)} style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border)' }}>
                  <div className="form-grid">
                    <div className="field">
                      <label>Monto real pagado (USD)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={payForm.amount}
                        onChange={(e) => setPayForm((f) => ({ ...f, amount: e.target.value }))}
                      />
                    </div>
                    <div className="field">
                      <label>Método de pago</label>
                      <select value={payForm.method} onChange={(e) => setPayForm((f) => ({ ...f, method: e.target.value }))}>
                        {PAYMENT_METHODS.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label>Fecha</label>
                      <input type="date" value={payForm.date} onChange={(e) => setPayForm((f) => ({ ...f, date: e.target.value }))} />
                    </div>
                    <div className="field">
                      <label>Nota (opcional)</label>
                      <input
                        type="text"
                        placeholder="Ej: Pago semanal"
                        value={payForm.note}
                        onChange={(e) => setPayForm((f) => ({ ...f, note: e.target.value }))}
                      />
                    </div>
                  </div>
                  <div className="btn-row" style={{ marginTop: 8 }}>
                    <button type="submit" className="btn small" disabled={busy}>
                      {busy ? 'Guardando…' : `Confirmar pago a ${group.captain}`}
                    </button>
                    <button type="button" className="btn secondary small" onClick={() => setPayingCaptain(null)} disabled={busy}>
                      Cancelar
                    </button>
                  </div>
                </form>
              )}
            </div>
          ))}
        </div>
      )}

      {history.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary className="text-muted" style={{ cursor: 'pointer', fontSize: 12 }}>
            Ver historial reciente de zarpes ({history.length})
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
            {history.map((z) => (
              <div
                key={z.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: 12,
                  padding: '4px 6px',
                  borderBottom: '1px solid var(--border)',
                  gap: 8,
                }}
              >
                <span>
                  {formatDate(z.date)} · <strong>{z.captain}</strong> · {UNIT_LABELS[z.unit] || z.unit}
                  {z.clientName ? ` — ${z.clientName}` : ''}
                </span>
                <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span className="badge general" style={{ fontSize: 11 }}>
                    {z.payStatus === 'paid' ? 'Pagado ✓' : z.payStatus === 'personal' ? 'Personal' : 'Cancelada'}
                  </span>
                  <button
                    type="button"
                    className="btn secondary small"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    onClick={() => handleSetStatus(z, 'pending')}
                  >
                    Reabrir
                  </button>
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

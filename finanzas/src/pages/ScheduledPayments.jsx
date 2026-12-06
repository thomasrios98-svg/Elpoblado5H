import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useData } from '../context/DataContext';
import StatCard from '../components/StatCard';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_SCOPES,
  PAYMENT_METHODS,
  REPARTO_SECTIONS,
  UNIT_LABELS,
  UNITS,
} from '../lib/constants';
import { formatDate, formatMoney, todayISO } from '../lib/format';
import { computeReparto, evaluateScheduledPayments, weeklyOpsNeed } from '../lib/reparto';

const SEC_LABEL = Object.fromEntries(REPARTO_SECTIONS.map((s) => [s.id, s.label]));
const PRIORITY_LABELS = { alta: 'Alta', media: 'Media', baja: 'Baja' };
const OWN_UNITS = UNITS.filter((u) => !u.thirdParty);

function ReadinessBadge({ item }) {
  if (item.readiness === 'ready') {
    return (
      <span className="badge income" style={{ whiteSpace: 'nowrap' }}>
        🟢 Ya puedes pagarlo
      </span>
    );
  }
  if (item.readiness === 'partial') {
    return (
      <span className="badge general" style={{ whiteSpace: 'nowrap' }}>
        🟡 Puedes abonar {formatMoney(item.canPayNow)} · faltan {formatMoney(item.missing)}
      </span>
    );
  }
  return (
    <span className="badge expense" style={{ whiteSpace: 'nowrap' }}>
      🔴 Esperar · faltan {formatMoney(item.missing)} en {SEC_LABEL[item.sec]}
    </span>
  );
}

export default function ScheduledPayments() {
  const {
    movements,
    repartoMovs,
    scheduledPayments,
    scheduledError,
    addMovement,
    addScheduledPayment,
    updateScheduledPayment,
    deleteScheduledPayment,
    loading,
  } = useData();

  const today = todayISO();
  const [form, setForm] = useState({
    title: '',
    totalAmount: '',
    priority: 'alta',
    dueDate: '',
    category: 'Mantenimiento',
    scope: 'general',
    unit: 'apto5h',
    note: '',
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  // Drawer de pago / abono inline
  const [payingId, setPayingId] = useState(null);
  const [payForm, setPayForm] = useState({ amount: '', method: '', date: todayISO(), note: '' });
  const [payBusy, setPayBusy] = useState(false);

  const { balances } = useMemo(() => computeReparto(movements, repartoMovs), [movements, repartoMovs]);
  const weeklyNeed = useMemo(() => weeklyOpsNeed(movements, today), [movements, today]);
  const evalRes = useMemo(
    () => evaluateScheduledPayments(scheduledPayments, balances, weeklyNeed),
    [scheduledPayments, balances, weeklyNeed]
  );

  async function handleAdd(e) {
    e.preventDefault();
    const amt = Number(form.totalAmount);
    if (!form.title.trim() || !(amt > 0) || saving) return;
    setSaving(true);
    setMsg('');
    try {
      await addScheduledPayment({
        title: form.title.trim(),
        totalAmount: Math.round(amt * 100) / 100,
        paidAmount: 0,
        status: 'pending',
        priority: form.priority,
        dueDate: form.dueDate || null,
        category: form.category,
        scope: form.scope,
        unit: form.scope === 'individual' ? form.unit : null,
        note: form.note.trim() || null,
      });
      setForm((f) => ({ ...f, title: '', totalAmount: '', dueDate: '', note: '' }));
      setMsg('Pago programado guardado.');
    } catch (err) {
      setMsg('No se pudo guardar: ' + (err?.message || String(err)));
    } finally {
      setSaving(false);
    }
  }

  function openPay(item) {
    setPayingId(item.id);
    setPayForm({
      amount: (item.readiness === 'partial' ? item.canPayNow : item.remaining).toFixed(2),
      method: '',
      date: todayISO(),
      note: item.note || '',
    });
  }

  async function confirmPay(item) {
    const amt = Number(payForm.amount);
    if (!(amt > 0) || !payForm.method || payBusy) return;
    setPayBusy(true);
    try {
      const cleanAmt = Math.round(amt * 100) / 100;
      const isPartial = cleanAmt < item.remaining - 0.005;
      await addMovement({
        type: 'expense',
        date: payForm.date || todayISO(),
        amount: cleanAmt,
        method: payForm.method,
        scope: item.scope || 'general',
        unit: item.scope === 'individual' ? item.unit || null : null,
        category: item.category || 'Otros',
        description: isPartial ? `Abono: ${item.title}` : item.title,
        note: payForm.note.trim() || `Pago programado (${formatMoney(cleanAmt)} de ${formatMoney(item.totalAmount)})`,
      });
      const nextPaid = Math.round((item.paidAmount + cleanAmt) * 100) / 100;
      const done = nextPaid >= item.totalAmount - 0.005;
      await updateScheduledPayment(item.id, {
        paidAmount: done ? item.totalAmount : nextPaid,
        status: done ? 'paid' : 'pending',
        lastPaidDate: payForm.date || todayISO(),
      });
      setPayingId(null);
      setMsg(done ? `Pagado completo: ${item.title}.` : `Abono de ${formatMoney(cleanAmt)} registrado en ${item.title}.`);
    } catch (err) {
      setMsg('Error al registrar pago: ' + (err?.message || String(err)));
    } finally {
      setPayBusy(false);
    }
  }

  async function handleDelete(item) {
    if (window.confirm(`¿Borrar el pago programado "${item.title}"?`)) {
      await deleteScheduledPayment(item.id);
    }
  }

  if (loading) return <div className="empty-state">Cargando datos…</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Pagos programados</h1>
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Conectado en vivo a tus saldos de <Link to="/reparto">Reparto</Link>. Protege tu colchón semanal de Operación (
            <strong>{formatMoney(weeklyNeed)}</strong>/sem) y nunca te sugiere tocar Préstamo.
          </p>
        </div>
      </div>

      {scheduledError && (
        <div className="rep-note warn">
          No se pudieron leer los pagos programados ({scheduledError.code || scheduledError.message}).
        </div>
      )}

      <div className="grid cols-4">
        <StatCard label="Total pendiente" value={evalRes.totalPending} tone={evalRes.totalPending > 0 ? 'expense' : 'income'} />
        <StatCard label={`Listos hoy (${evalRes.readyCount})`} value={evalRes.readyTotal} tone="income" />
        <StatCard label="Operación libre (sin colchón)" value={evalRes.potFree.ops} tone="neutral" />
        <StatCard label="Mantenimiento disponible" value={evalRes.potFree.mant} tone="neutral" />
      </div>

      {msg && (
        <div className="rep-note ok" style={{ marginTop: 12 }}>
          {msg}
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="section-title">Pendientes por pagar ({evalRes.items.length})</div>
        {evalRes.items.length === 0 ? (
          <div className="empty-state">
            No tienes pagos programados pendientes. Agrega abajo lo que debas (ej. teléfono Richard, reparaciones Cheo, marina,
            condominio) y la app te avisará cuándo ya puedes pagar cada uno.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {evalRes.items.map((item) => (
              <div key={item.id} className="rep-pending" style={{ margin: 0 }}>
                <div className="rep-sec-head" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <strong>{item.title}</strong>{' '}
                    <span className="text-muted" style={{ fontSize: 12 }}>
                      · Prioridad {PRIORITY_LABELS[item.priority] || item.priority} · {SEC_LABEL[item.sec]} ({item.category})
                      {item.scope === 'individual' && item.unit ? ` · ${UNIT_LABELS[item.unit] || item.unit}` : ' · General'}
                      {item.dueDate ? ` · Límite: ${formatDate(item.dueDate)}` : ''}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 15 }}>{formatMoney(item.remaining)}</strong>
                    <ReadinessBadge item={item} />
                  </div>
                </div>

                {item.paidAmount > 0 && (
                  <div className="text-muted" style={{ fontSize: 12, marginTop: 4 }}>
                    Abonado {formatMoney(item.paidAmount)} de {formatMoney(item.totalAmount)} (faltan {formatMoney(item.remaining)}).
                  </div>
                )}
                {item.note && (
                  <div className="text-muted" style={{ fontSize: 12, marginTop: 4 }}>
                    {item.note}
                  </div>
                )}

                <div className="btn-row" style={{ marginTop: 10 }}>
                  <button type="button" className="btn small" onClick={() => (payingId === item.id ? setPayingId(null) : openPay(item))}>
                    {payingId === item.id ? 'Cancelar' : 'Pagar / Abonar'}
                  </button>
                  <button type="button" className="btn danger small" onClick={() => handleDelete(item)}>
                    Borrar
                  </button>
                </div>

                {payingId === item.id && (
                  <div
                    style={{
                      marginTop: 12,
                      paddingTop: 12,
                      borderTop: '1px solid var(--border)',
                    }}
                  >
                    <div className="form-grid">
                      <div className="field">
                        <label>Monto a pagar / abonar (USD)</label>
                        <input
                          type="number"
                          min="0.01"
                          max={item.remaining}
                          step="0.01"
                          value={payForm.amount}
                          onChange={(e) => setPayForm((f) => ({ ...f, amount: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label>Método de pago</label>
                        <select value={payForm.method} onChange={(e) => setPayForm((f) => ({ ...f, method: e.target.value }))}>
                          <option value="">Selecciona método…</option>
                          {PAYMENT_METHODS.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label>Fecha</label>
                        <input
                          type="date"
                          value={payForm.date}
                          onChange={(e) => setPayForm((f) => ({ ...f, date: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label>Nota (opcional)</label>
                        <input
                          type="text"
                          value={payForm.note}
                          onChange={(e) => setPayForm((f) => ({ ...f, note: e.target.value }))}
                        />
                      </div>
                    </div>
                    <div className="btn-row" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn small"
                        disabled={payBusy || !payForm.method || !(Number(payForm.amount) > 0)}
                        onClick={() => confirmPay(item)}
                      >
                        {payBusy ? 'Registrando…' : 'Confirmar pago y registrar gasto'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <form className="card" style={{ marginTop: 16 }} onSubmit={handleAdd}>
        <div className="section-title">Programar nuevo pago</div>
        <div className="form-grid">
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label>Concepto / a quién</label>
            <input
              type="text"
              placeholder="Ej: Teléfono Richard (2da mitad), Reparaciones Cheo, Marina mes pasado…"
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
            />
          </div>
          <div className="field">
            <label>Monto pendiente (USD)</label>
            <input
              type="number"
              min="0.01"
              step="0.01"
              placeholder="0.00"
              value={form.totalAmount}
              onChange={(e) => setForm((f) => ({ ...f, totalAmount: e.target.value }))}
            />
          </div>
          <div className="field">
            <label>Prioridad</label>
            <select value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}>
              <option value="alta">Alta</option>
              <option value="media">Media</option>
              <option value="baja">Baja</option>
            </select>
          </div>
          <div className="field">
            <label>Categoría (define de qué pote sale)</label>
            <select value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Alcance</label>
            <select value={form.scope} onChange={(e) => setForm((f) => ({ ...f, scope: e.target.value }))}>
              {EXPENSE_SCOPES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
          {form.scope === 'individual' && (
            <div className="field">
              <label>Unidad</label>
              <select value={form.unit} onChange={(e) => setForm((f) => ({ ...f, unit: e.target.value }))}>
                {OWN_UNITS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label>Fecha límite (opcional)</label>
            <input
              type="date"
              value={form.dueDate}
              onChange={(e) => setForm((f) => ({ ...f, dueDate: e.target.value }))}
            />
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label>Nota (opcional)</label>
            <input
              type="text"
              placeholder="Ej: Ya pagué $160 de $320, falta la segunda mitad"
              value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
            />
          </div>
        </div>
        <div className="btn-row" style={{ marginTop: 12 }}>
          <button type="submit" className="btn" disabled={saving || !form.title.trim() || !(Number(form.totalAmount) > 0)}>
            {saving ? 'Guardando…' : 'Agregar pago programado'}
          </button>
        </div>
      </form>

      {evalRes.paid.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="section-title">Pagados ({evalRes.paid.length})</div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Concepto</th>
                  <th>Categoría</th>
                  <th>Último pago</th>
                  <th style={{ textAlign: 'right' }}>Monto</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {evalRes.paid.map((p) => (
                  <tr key={p.id}>
                    <td>{p.title}</td>
                    <td>{p.category}</td>
                    <td>{p.lastPaidDate ? formatDate(p.lastPaidDate) : '—'}</td>
                    <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(p.totalAmount)}</td>
                    <td>
                      <button type="button" className="btn danger small" onClick={() => handleDelete(p)}>
                        Borrar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

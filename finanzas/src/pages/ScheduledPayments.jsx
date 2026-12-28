import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { addMonths, format, parseISO } from 'date-fns';
import { useData } from '../context/DataContext';
import StatCard from '../components/StatCard';
import ZarpesMarinosCard from '../components/ZarpesMarinosCard';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_SCOPES,
  PAYMENT_METHODS,
  REPARTO_ACCOUNTS,
  REPARTO_SECTIONS,
  UNIT_LABELS,
  UNITS,
} from '../lib/constants';
import { formatDate, formatMoney, todayISO } from '../lib/format';
import { computeReparto, evaluateScheduledPayments, weeklyOpsNeed } from '../lib/reparto';

const SEC_LABEL = Object.fromEntries(REPARTO_SECTIONS.map((s) => [s.id, s.label]));
const ACC_SEC = Object.fromEntries(REPARTO_ACCOUNTS.map((a) => [a.id, a.sec]));
const TARGET_ACC_BY_METHOD_SEC = {
  binance: { pre: 'usdt', mant: 'sol', sal: 'eth', ops: 'btc' },
  pago_movil: { pre: 'usdt', mant: 'sol', sal: 'eth', ops: 'btc' },
  zelle: { pre: 'bofa6614', mant: 'chase_mant', sal: 'bofa4962', ops: 'chase_ops' },
  tarjeta: { pre: 'bofa6614', mant: 'chase_mant', sal: 'bofa4962', ops: 'chase_ops' },
  efectivo: { pre: 'efectivo', mant: 'efectivo', sal: 'efectivo', ops: 'efectivo' },
};
const PRIORITY_LABELS = { alta: 'Alta', media: 'Media', baja: 'Baja' };
const OWN_UNITS = UNITS.filter((u) => !u.thirdParty);

// Costos operativos estándar por salida (gasolina a ~$0.50/L: 30L pequeñas, 50L Yamaha).
const SALIDA_BOATS = [
  { id: 'kichi', label: 'Kichi (25–30 L)', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
  { id: 'yamaha', label: 'Yamaha (40–50 L)', marino: 50, muelle: 10, gasolina: 25, litros: '50 L' },
  { id: 'lukisea', label: 'Luki Sea (25–30 L)', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
  { id: 'bebada', label: 'La Bebada · Diego (25–30 L)', marino: 50, muelle: 10, gasolina: 15, litros: '30 L' },
];

function formatPaySources(sources) {
  if (!sources || sources.length === 0) return '';
  if (sources.length === 1) return sources[0].label;
  return sources.map((s) => `${s.label} (${formatMoney(s.amount)})`).join(' + ');
}

/** Separa lo acumulado hasta ayer vs las salidas del día de hoy en acumuladores de salidas (marino/muelle/gasolina). */
function splitTodaySalida(item, todayStr) {
  const isSalida = Boolean(item?.salidaKind) || /^sp_salida_(marino|muelle|gasolina)_/.test(item?.id || '');
  if (!isSalida || !todayStr || !item?.note || !(item.remaining > 0)) {
    return { hasToday: false, todayAmt: 0, prevAmt: item?.remaining || 0 };
  }
  const escaped = todayStr.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  const re = new RegExp(`(?:(\\d+)\\s+(?:salidas?|toques?)\\s*\\()?${escaped}[^$]{0,28}\\$([0-9]+(?:\\.[0-9]+)?)`, 'gi');
  let sum = 0;
  let m;
  while ((m = re.exec(item.note)) !== null) {
    const qty = m[1] ? Number(m[1]) : 1;
    const unitAmt = Number(m[2] || 0);
    if (unitAmt > 0) sum += qty * unitAmt;
  }
  const todayAmt = Math.round(Math.min(item.remaining, sum) * 100) / 100;
  const prevAmt = Math.round(Math.max(0, item.remaining - todayAmt) * 100) / 100;
  return { hasToday: todayAmt > 0, todayAmt, prevAmt };
}

function ReadinessBadge({ item }) {
  const srcText = formatPaySources(item.paySources);
  if (item.readiness === 'ready') {
    return (
      <span className="badge income" style={{ whiteSpace: 'normal', lineHeight: 1.3 }}>
        {srcText ? `🟢 Pagar con ${srcText}` : '🟢 Ya puedes pagarlo'}
      </span>
    );
  }
  if (item.readiness === 'partial') {
    return (
      <span className="badge general" style={{ whiteSpace: 'normal', lineHeight: 1.3 }}>
        {srcText
          ? `🟡 Abonar ${formatMoney(item.canPayNow)} (${srcText}) · faltan ${formatMoney(item.missing)}`
          : `🟡 Puedes abonar ${formatMoney(item.canPayNow)} · faltan ${formatMoney(item.missing)}`}
      </span>
    );
  }
  return (
    <span className="badge expense" style={{ whiteSpace: 'normal', lineHeight: 1.3 }}>
      {item.remaining <= 100
        ? `🟠 Faltan ${formatMoney(item.missing)} en ${SEC_LABEL[item.sec]} (puedes prestar de otro pote)`
        : `🔴 Esperar · faltan ${formatMoney(item.missing)} en ${SEC_LABEL[item.sec]}`}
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
    addRepartoMov,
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
    monthly: false,
    note: '',
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  // Drawer de pago / abono inline
  const [payingId, setPayingId] = useState(null);
  const [payForm, setPayForm] = useState({ amount: '', method: '', date: todayISO(), note: '', borrowFrom: '' });
  const [payBusy, setPayBusy] = useState(false);

  // Drawer de edición inline
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({ title: '', totalAmount: '', priority: 'alta', dueDate: '', monthly: false, note: '' });
  const [editBusy, setEditBusy] = useState(false);

  // Sumador rápido de costos por salida (marino + toque de muelle + gasolina)
  const [salidaForm, setSalidaForm] = useState({ unit: 'kichi', date: todayISO(), count: 1 });
  const [salidaBusy, setSalidaBusy] = useState(false);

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
        monthly: Boolean(form.monthly),
        note: form.note.trim() || null,
      });
      setForm((f) => ({ ...f, title: '', totalAmount: '', dueDate: '', monthly: false, note: '' }));
      setMsg('Pago programado guardado.');
    } catch (err) {
      setMsg('No se pudo guardar: ' + (err?.message || String(err)));
    } finally {
      setSaving(false);
    }
  }

  function openEdit(item) {
    setPayingId(null);
    setEditingId(item.id);
    setEditForm({
      title: item.title || '',
      totalAmount: String(item.totalAmount || ''),
      priority: item.priority || 'media',
      dueDate: item.dueDate || '',
      monthly: Boolean(item.monthly),
      note: item.note || '',
    });
  }

  async function saveEdit(item) {
    const amt = Number(editForm.totalAmount);
    if (!editForm.title.trim() || !(amt > 0) || editBusy) return;
    setEditBusy(true);
    try {
      const cleanAmt = Math.round(amt * 100) / 100;
      const done = item.paidAmount >= cleanAmt - 0.005;
      await updateScheduledPayment(item.id, {
        title: editForm.title.trim(),
        totalAmount: cleanAmt,
        priority: editForm.priority,
        dueDate: editForm.dueDate || null,
        monthly: Boolean(editForm.monthly),
        note: editForm.note.trim() || null,
        status: done ? 'paid' : 'pending',
      });
      setEditingId(null);
      setMsg(`Actualizado: ${editForm.title.trim()}.`);
    } catch (err) {
      setMsg('No se pudo actualizar: ' + (err?.message || String(err)));
    } finally {
      setEditBusy(false);
    }
  }

  function openPay(item) {
    setEditingId(null);
    setPayingId(item.id);
    setPayForm({
      amount: (item.readiness === 'partial' ? item.canPayNow : item.remaining).toFixed(2),
      method: '',
      date: todayISO(),
      note: item.note || '',
      borrowFrom: '',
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
      const finalTotal = done && nextPaid > item.totalAmount ? nextPaid : item.totalAmount;
      await updateScheduledPayment(item.id, {
        totalAmount: finalTotal,
        paidAmount: done ? finalTotal : nextPaid,
        status: done ? 'paid' : 'pending',
        lastPaidDate: payForm.date || todayISO(),
      });
      let loanMsg = '';
      if (payForm.borrowFrom && ACC_SEC[payForm.borrowFrom] && ACC_SEC[payForm.borrowFrom] !== item.sec) {
        const toAcc = TARGET_ACC_BY_METHOD_SEC[payForm.method]?.[item.sec] || 'btc';
        if (toAcc !== payForm.borrowFrom) {
          await addRepartoMov({
            fecha: payForm.date || todayISO(),
            de: payForm.borrowFrom,
            a: toAcc,
            monto: cleanAmt,
            reponer: true,
            nota: `Préstamo interno para pagar: ${item.title}`,
          });
          loanMsg = ` Se anotó préstamo interno (${SEC_LABEL[item.sec]} → ${SEC_LABEL[ACC_SEC[payForm.borrowFrom]]}) para reponerse solo.`;
        }
      }
      let repeatedMsg = '';
      if (done && item.monthly) {
        const baseDate = item.dueDate || payForm.date || todayISO();
        const nextDue = format(addMonths(parseISO(baseDate), 1), 'yyyy-MM-dd');
        await addScheduledPayment({
          title: item.title,
          totalAmount: item.totalAmount,
          paidAmount: 0,
          status: 'pending',
          priority: item.priority || 'media',
          dueDate: nextDue,
          category: item.category || 'Otros',
          scope: item.scope || 'general',
          unit: item.scope === 'individual' ? item.unit || null : null,
          monthly: true,
          note: item.note || null,
        });
        repeatedMsg = ` Programado el siguiente para el ${formatDate(nextDue)}.`;
      }
      setPayingId(null);
      setMsg(
        done
          ? `Pagado completo: ${item.title}.${repeatedMsg}${loanMsg}`
          : `Abono de ${formatMoney(cleanAmt)} registrado en ${item.title}.${loanMsg}`
      );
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

  async function handleAddSalida(e) {
    e.preventDefault();
    const boat = SALIDA_BOATS.find((b) => b.id === salidaForm.unit) || SALIDA_BOATS[0];
    const n = Math.max(1, Math.round(Number(salidaForm.count) || 1));
    if (salidaBusy) return;
    setSalidaBusy(true);
    setMsg('');
    try {
      const unitLabel = UNIT_LABELS[boat.id] || boat.id;
      const dateTag = formatDate(salidaForm.date || todayISO());
      const parts = [
        {
          kind: 'marino',
          title: `Marinos pendientes — ${unitLabel}`,
          amount: boat.marino * n,
          category: 'Personal',
          addNote: `${n} salida${n === 1 ? '' : 's'} (${dateTag}) × $${boat.marino}`,
        },
        {
          kind: 'muelle',
          title: `Toques de muelle pendientes — ${unitLabel}`,
          amount: boat.muelle * n,
          category: 'Marina/Muelle',
          addNote: `${n} toque${n === 1 ? '' : 's'} (${dateTag}) × $${boat.muelle}`,
        },
        {
          kind: 'gasolina',
          title: `Gasolina por reponer — ${unitLabel}`,
          amount: boat.gasolina * n,
          category: 'Gasolina',
          addNote: `${n} salida${n === 1 ? '' : 's'} (${dateTag}) × ~${boat.litros} ($${boat.gasolina})`,
        },
      ];

      for (const part of parts) {
        const existing = scheduledPayments.find(
          (p) => p.status !== 'paid' && p.salidaKind === part.kind && p.unit === boat.id
        );
        if (existing) {
          const nextTotal = Math.round((Number(existing.totalAmount || 0) + part.amount) * 100) / 100;
          const nextNote = existing.note ? `${existing.note} · ${part.addNote}` : part.addNote;
          await updateScheduledPayment(existing.id, { totalAmount: nextTotal, note: nextNote });
        } else {
          await addScheduledPayment({
            title: part.title,
            totalAmount: part.amount,
            paidAmount: 0,
            status: 'pending',
            priority: 'alta',
            dueDate: null,
            category: part.category,
            scope: 'individual',
            unit: boat.id,
            monthly: false,
            salidaKind: part.kind,
            note: part.addNote,
          });
        }
      }
      const totalAdded = (boat.marino + boat.muelle + boat.gasolina) * n;
      setMsg(
        `Sumados gastos de ${n} salida${n === 1 ? '' : 's'} de ${unitLabel} (+${formatMoney(totalAdded)}: marino $${boat.marino * n}, muelle $${boat.muelle * n}, gasolina $${boat.gasolina * n}).`
      );
    } catch (err) {
      setMsg('No se pudo sumar la salida: ' + (err?.message || String(err)));
    } finally {
      setSalidaBusy(false);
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
        <StatCard label="Efectivo Tucacas disponible" value={evalRes.tucacasCashTotal} tone="neutral" />
        <StatCard label="Mantenimiento disponible" value={evalRes.potFree.mant} tone="neutral" />
      </div>

      {msg && (
        <div className="rep-note ok" style={{ marginTop: 12 }}>
          {msg}
        </div>
      )}

      <form className="card" style={{ marginTop: 16 }} onSubmit={handleAddSalida}>
        <div className="section-title">⛽ Sumar gastos de salida (marino + muelle + gasolina)</div>
        <p className="text-muted" style={{ fontSize: 13, marginTop: -6 }}>
          Cada vez que salga una lancha, súmala aquí en 1 clic: acumula automático el marino ($50), toque de muelle ($10) y gasolina
          estimada ($15 Kichi/Luki Sea · $25 Yamaha) para tener el total listo el lunes.
        </p>
        <div className="form-grid">
          <div className="field">
            <label>Lancha</label>
            <select value={salidaForm.unit} onChange={(e) => setSalidaForm((f) => ({ ...f, unit: e.target.value }))}>
              {SALIDA_BOATS.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label} — ${b.marino + b.muelle + b.gasolina}/salida
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Cantidad de salidas</label>
            <input
              type="number"
              min="1"
              step="1"
              value={salidaForm.count}
              onChange={(e) => setSalidaForm((f) => ({ ...f, count: e.target.value }))}
            />
          </div>
          <div className="field">
            <label>Fecha</label>
            <input
              type="date"
              value={salidaForm.date}
              onChange={(e) => setSalidaForm((f) => ({ ...f, date: e.target.value }))}
            />
          </div>
        </div>
        <div className="btn-row" style={{ marginTop: 10 }}>
          <button type="submit" className="btn small" disabled={salidaBusy}>
            {salidaBusy ? 'Sumando…' : '+ Sumar gastos de salida'}
          </button>
        </div>
      </form>

      <ZarpesMarinosCard />

      <div className="card" style={{ marginTop: 16 }}>
        <div className="section-title">Pendientes por pagar ({evalRes.items.length})</div>
        {evalRes.items.length === 0 ? (
          <div className="empty-state">
            No tienes pagos programados pendientes. Agrega abajo lo que debas (ej. teléfono Richard, reparaciones Cheo, marina,
            condominio) y la app te avisará cuándo ya puedes pagar cada uno.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {evalRes.items.map((item) => {
              const todaySplit = splitTodaySalida(item, today);
              return (
              <div key={item.id} className="rep-pending" style={{ margin: 0 }}>
                <div className="rep-sec-head" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <strong>{item.title}</strong>{' '}
                    {item.monthly && (
                      <span className="badge general" style={{ fontSize: 11, marginRight: 4 }}>
                        🔁 Mensual
                      </span>
                    )}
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

                {todaySplit.hasToday && (
                  <div className="rep-note warn" style={{ marginTop: 6, marginBottom: 4, padding: '6px 10px', fontSize: 12 }}>
                    {todaySplit.prevAmt > 0 ? (
                      <>
                        📅 <strong>Hasta ayer: {formatMoney(todaySplit.prevAmt)}</strong> · Incluye salida de hoy ({formatDate(today)}):{' '}
                        <strong>{formatMoney(todaySplit.todayAmt)}</strong>
                      </>
                    ) : (
                      <>
                        📅 Corresponde solo a la salida de <strong>hoy ({formatDate(today)}): {formatMoney(todaySplit.todayAmt)}</strong> (semana anterior al día)
                      </>
                    )}
                  </div>
                )}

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
                  <button
                    type="button"
                    className="btn secondary small"
                    onClick={() => (editingId === item.id ? setEditingId(null) : openEdit(item))}
                  >
                    {editingId === item.id ? 'Cerrar edición' : 'Editar'}
                  </button>
                  <button type="button" className="btn danger small" onClick={() => handleDelete(item)}>
                    Borrar
                  </button>
                </div>

                {editingId === item.id && (
                  <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                    <div className="form-grid">
                      <div className="field" style={{ gridColumn: '1 / -1' }}>
                        <label>Concepto</label>
                        <input
                          type="text"
                          value={editForm.title}
                          onChange={(e) => setEditForm((f) => ({ ...f, title: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label>Monto total (USD)</label>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          value={editForm.totalAmount}
                          onChange={(e) => setEditForm((f) => ({ ...f, totalAmount: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label>Prioridad</label>
                        <select value={editForm.priority} onChange={(e) => setEditForm((f) => ({ ...f, priority: e.target.value }))}>
                          <option value="alta">Alta</option>
                          <option value="media">Media</option>
                          <option value="baja">Baja</option>
                        </select>
                      </div>
                      <div className="field">
                        <label>Fecha límite</label>
                        <input
                          type="date"
                          value={editForm.dueDate}
                          onChange={(e) => setEditForm((f) => ({ ...f, dueDate: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label>Nota</label>
                        <input
                          type="text"
                          value={editForm.note}
                          onChange={(e) => setEditForm((f) => ({ ...f, note: e.target.value }))}
                        />
                      </div>
                      <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={editForm.monthly}
                          onChange={(e) => setEditForm((f) => ({ ...f, monthly: e.target.checked }))}
                        />
                        <span>Se repite todos los meses (crea el del mes siguiente al pagarlo)</span>
                      </label>
                    </div>
                    <div className="btn-row" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn small"
                        disabled={editBusy || !editForm.title.trim() || !(Number(editForm.totalAmount) > 0)}
                        onClick={() => saveEdit(item)}
                      >
                        {editBusy ? 'Guardando…' : 'Guardar cambios'}
                      </button>
                    </div>
                  </div>
                )}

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
                        <label>Monto real pagado (USD — puedes poner más o menos del estimado)</label>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          value={payForm.amount}
                          onChange={(e) => setPayForm((f) => ({ ...f, amount: e.target.value }))}
                        />
                        {todaySplit.hasToday && todaySplit.prevAmt > 0 && (
                          <div className="btn-row" style={{ marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn secondary small"
                              onClick={() => setPayForm((f) => ({ ...f, amount: todaySplit.prevAmt.toFixed(2) }))}
                            >
                              Solo hasta ayer ({formatMoney(todaySplit.prevAmt)})
                            </button>
                            <button
                              type="button"
                              className="btn secondary small"
                              onClick={() => setPayForm((f) => ({ ...f, amount: item.remaining.toFixed(2) }))}
                            >
                              Total con hoy ({formatMoney(item.remaining)})
                            </button>
                          </div>
                        )}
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
                      <div className="field" style={{ gridColumn: '1 / -1' }}>
                        <label>¿Lo sacaste prestado de otro pote? (se repone solo en próximos cobros)</label>
                        <select
                          value={payForm.borrowFrom}
                          onChange={(e) => setPayForm((f) => ({ ...f, borrowFrom: e.target.value }))}
                        >
                          <option value="">No — salió de su pote normal ({SEC_LABEL[item.sec]})</option>
                          {REPARTO_ACCOUNTS.filter((a) => a.sec !== item.sec).map((a) => (
                            <option key={a.id} value={a.id}>
                              Sí, prestado de {a.label} ({SEC_LABEL[a.sec]})
                            </option>
                          ))}
                        </select>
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
              );
            })}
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
          <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={form.monthly}
              onChange={(e) => setForm((f) => ({ ...f, monthly: e.target.checked }))}
            />
            <span>Se repite todos los meses (ej. Marina, Condominio — crea el mes siguiente al pagarlo)</span>
          </label>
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

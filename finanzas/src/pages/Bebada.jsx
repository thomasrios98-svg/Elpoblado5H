import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { endOfWeek, format, startOfMonth, startOfWeek, subWeeks } from 'date-fns';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { useData } from '../context/DataContext';
import PeriodPicker from '../components/PeriodPicker';
import StatCard from '../components/StatCard';
import { availableYears, computeThirdPartyReserve, computeThirdPartySummary, filterMovements } from '../lib/calculations';
import { LIQUIDACION_CATEGORY, METHOD_LABELS, PAYMENT_METHODS } from '../lib/constants';
import { MONTH_NAMES, formatDate, formatMoney, todayISO } from '../lib/format';
import { downloadBebadaReportPDF, shareBebadaReportPDF } from '../lib/bebadaPdf';

const CHART_COLORS = ['#0e7c86', '#1e3a5f', '#d97706', '#2f7d5f', '#6d4fc2', '#c0392b', '#0284c7', '#64748b'];

export default function Bebada() {
  const { movements, transfers, scheduledPayments, addMovement, loading } = useData();
  const now = new Date();
  const [scopeMode, setScopeMode] = useState('all'); // 'all' | 'this_week' | 'last_week' | 'monthly' | 'annual' | 'custom'
  const [period, setPeriod] = useState({ year: now.getFullYear(), month: now.getMonth() + 1 });
  const [customRange, setCustomRange] = useState(() => ({
    from: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
    to: todayISO(),
  }));
  const [copied, setCopied] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfMsg, setPdfMsg] = useState('');

  const weekRange = useMemo(() => {
    const base = scopeMode === 'last_week' ? subWeeks(new Date(), 1) : new Date();
    const from = format(startOfWeek(base, { weekStartsOn: 1 }), 'yyyy-MM-dd');
    const to = format(endOfWeek(base, { weekStartsOn: 1 }), 'yyyy-MM-dd');
    return { from, to };
  }, [scopeMode]);

  // Formulario rápido para registrar una liquidación / pago entregado a Diego
  const [payForm, setPayForm] = useState({
    date: todayISO(),
    method: 'zelle',
    amount: '',
    note: '',
  });
  const [payBusy, setPayBusy] = useState(false);
  const [payMsg, setPayMsg] = useState('');

  const years = useMemo(() => availableYears(movements, transfers), [movements, transfers]);

  const filtered = useMemo(() => {
    if (scopeMode === 'all') return movements;
    if (scopeMode === 'this_week' || scopeMode === 'last_week') {
      return movements.filter((m) => (m.date || '') >= weekRange.from && (m.date || '') <= weekRange.to);
    }
    if (scopeMode === 'custom') {
      const from = customRange.from || '0000-01-01';
      const to = customRange.to || '9999-12-31';
      return movements.filter((m) => (m.date || '') >= from && (m.date || '') <= to);
    }
    const f = scopeMode === 'monthly' ? period : { year: period.year };
    return filterMovements(movements, f);
  }, [movements, scopeMode, period, weekRange, customRange]);

  const summary = useMemo(() => computeThirdPartySummary(filtered, 'bebada'), [filtered]);
  const allTime = useMemo(() => computeThirdPartySummary(movements, 'bebada'), [movements]);
  const reserve = useMemo(
    () => computeThirdPartyReserve(movements, scheduledPayments, 'bebada', todayISO()),
    [movements, scheduledPayments]
  );
  const transferableAllTime = useMemo(
    () => Math.max(0, Math.round((allTime.ownerDue - reserve.totalReserve) * 100) / 100),
    [allTime.ownerDue, reserve.totalReserve]
  );
  const transferablePeriod = useMemo(
    () => Math.max(0, Math.round((summary.ownerDue - reserve.totalReserve) * 100) / 100),
    [summary.ownerDue, reserve.totalReserve]
  );
  const reserveShortfall = useMemo(
    () => Math.max(0, Math.round((reserve.totalReserve - Math.max(0, allTime.ownerDue)) * 100) / 100),
    [allTime.ownerDue, reserve.totalReserve]
  );

  const periodMeta = useMemo(() => {
    if (scopeMode === 'all') {
      return { title: 'Acumulado total', slug: 'acumulado_total' };
    }
    if (scopeMode === 'this_week' || scopeMode === 'last_week') {
      return {
        title: `Semana ${formatDate(weekRange.from)} al ${formatDate(weekRange.to)}`,
        slug: `semana_${weekRange.from}_al_${weekRange.to}`,
      };
    }
    if (scopeMode === 'custom') {
      const fromStr = customRange.from ? formatDate(customRange.from) : 'Inicio';
      const toStr = customRange.to ? formatDate(customRange.to) : 'Hoy';
      return {
        title: `${fromStr} al ${toStr}`,
        slug: `${customRange.from || 'inicio'}_al_${customRange.to || todayISO()}`,
      };
    }
    if (scopeMode === 'monthly') {
      const mName = MONTH_NAMES[(period.month || 1) - 1] || String(period.month);
      const mPad = String(period.month).padStart(2, '0');
      return { title: `${mName} ${period.year}`, slug: `${period.year}-${mPad}` };
    }
    return { title: `Año ${period.year}`, slug: String(period.year) };
  }, [scopeMode, weekRange, customRange, period]);

  const barChartData = useMemo(
    () => [
      { name: 'Facturación', monto: summary.grossIncome, color: '#1e3a5f' },
      {
        name: 'Diego + abonos',
        monto: Math.round((summary.ownerShare + (summary.ownerReimbursements || 0)) * 100) / 100,
        color: '#0e7c86',
      },
      { name: `Comisión ${summary.commissionPct}%`, monto: summary.commission, color: '#2f7d5f' },
      { name: 'Gastos lancha', monto: summary.boatExpenses, color: '#c0392b' },
    ],
    [summary]
  );

  const canSharePdf = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  function getPdfPayload() {
    return {
      summary,
      allTime,
      reserve,
      periodTitle: periodMeta.title,
      showHistoricalNote: scopeMode !== 'all',
      transferable: transferablePeriod,
    };
  }

  function handleDownloadPdf() {
    setPdfBusy(true);
    setPdfMsg('');
    try {
      downloadBebadaReportPDF(getPdfPayload(), `Reporte_La_Bebada_${periodMeta.slug}.pdf`);
      setPdfMsg('PDF descargado.');
      setTimeout(() => setPdfMsg(''), 3000);
    } catch (err) {
      setPdfMsg('No se pudo generar el PDF: ' + (err?.message || String(err)));
    } finally {
      setPdfBusy(false);
    }
  }

  async function handleSharePdf() {
    setPdfBusy(true);
    setPdfMsg('');
    try {
      const res = await shareBebadaReportPDF(getPdfPayload(), `Reporte_La_Bebada_${periodMeta.slug}.pdf`);
      setPdfMsg(res === 'shared' ? 'PDF compartido.' : 'PDF descargado.');
      setTimeout(() => setPdfMsg(''), 3000);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setPdfMsg('No se pudo compartir: ' + (err?.message || String(err)));
      }
    } finally {
      setPdfBusy(false);
    }
  }

  function buildWhatsAppText() {
    const periodTitle = periodMeta.title;
    const lines = [
      `*Resumen La Bebada — ${periodTitle}*`,
      '',
      `• Facturación bruta (${summary.perSalida.tripCount} salida${summary.perSalida.tripCount === 1 ? '' : 's'}): ${formatMoney(summary.grossIncome)}`,
      `• Comisión gestión (${summary.commissionPct}%): -${formatMoney(summary.commission)}`,
      `• Parte propietario (${100 - summary.commissionPct}%): ${formatMoney(summary.ownerShare)}`,
      ...(summary.ownerReimbursements > 0
        ? [`• Abonos / cruces Diego (sin comisión): +${formatMoney(summary.ownerReimbursements)}`]
        : []),
      `• Gastos de la lancha: -${formatMoney(summary.boatExpenses)}`,
      `• Saldo neto Diego: ${formatMoney(summary.ownerNet)}`,
    ];
    if (summary.ownerPaid > 0) {
      lines.push(`• Pagos ya entregados: -${formatMoney(summary.ownerPaid)}`);
    }
    lines.push(`• Saldo en custodia de Diego: ${formatMoney(summary.ownerDue)}`);
    if (reserve.totalReserve > 0) {
      const parts = [];
      if (reserve.upcomingCount > 0) {
        parts.push(
          `${reserve.upcomingCount} salida${reserve.upcomingCount === 1 ? '' : 's'} futura${reserve.upcomingCount === 1 ? '' : 's'} × ${formatMoney(reserve.costCfg.total)}`
        );
      }
      if (reserve.pendingScheduledTotal > 0) {
        parts.push(`gastos pendientes ${formatMoney(reserve.pendingScheduledTotal)}`);
      }
      lines.push(`• Reserva gastos operativos (${parts.join(' + ')}): -${formatMoney(reserve.totalReserve)}`);
      lines.push(`• *Disponible para transferir hoy: ${formatMoney(transferablePeriod)}*`);
    } else {
      lines.push(`• *Saldo por transferir a Diego: ${formatMoney(summary.ownerDue)}*`);
    }

    if (summary.expensesByCategory.length > 0) {
      lines.push('', '*Gastos por categoría:*');
      for (const c of summary.expensesByCategory) {
        const pctStr = summary.grossIncome > 0 ? ` (${c.pctOfGross.toFixed(1)}% de facturación)` : '';
        lines.push(`- ${c.category}: -${formatMoney(c.amount)}${pctStr}`);
      }
    }
    if (summary.byMethod.length > 0) {
      lines.push('', '*Por método de pago:*');
      for (const m of summary.byMethod) {
        const label = METHOD_LABELS[m.method] || m.method;
        lines.push(`- ${label}: cobrado ${formatMoney(m.grossIncome)} · gastos -${formatMoney(m.boatExpenses)} · neto Diego ${formatMoney(m.netDue)}`);
      }
    }
    if (summary.incomes.length > 0) {
      lines.push('', '*Detalle de salidas:*');
      for (const item of summary.incomes) {
        lines.push(`- ${formatDate(item.mv.date)}: ${item.mv.description} · ${formatMoney(item.gross)}`);
      }
    }
    if (summary.expenses.length > 0) {
      lines.push('', '*Detalle de gastos:*');
      for (const e of summary.expenses) {
        lines.push(`- ${formatDate(e.date)} (${e.category}): ${e.description} · -${formatMoney(e.amount)}`);
      }
    }
    return lines.join('\n');
  }

  async function copyWhatsApp() {
    try {
      await navigator.clipboard.writeText(buildWhatsAppText());
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  }

  async function handlePayDiego(e) {
    e.preventDefault();
    const amt = Number(payForm.amount);
    if (!(amt > 0) || payBusy) return;
    setPayBusy(true);
    setPayMsg('');
    try {
      await addMovement({
        type: 'expense',
        date: payForm.date || todayISO(),
        amount: Math.round(amt * 100) / 100,
        method: payForm.method,
        unit: 'bebada',
        scope: 'individual',
        category: LIQUIDACION_CATEGORY,
        description: 'Liquidación a Diego Martini — La Bebada',
        note: payForm.note.trim() || null,
      });
      setPayForm((f) => ({ ...f, amount: '', note: '' }));
      setPayMsg(`Pago de ${formatMoney(amt)} a Diego registrado.`);
    } catch (err) {
      setPayMsg('No se pudo guardar: ' + (err?.message || String(err)));
    } finally {
      setPayBusy(false);
    }
  }

  if (loading) return <div className="empty-state">Cargando datos…</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>La Bebada</h1>
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Propietario: <strong>Diego Martini</strong> · Tu comisión: <strong>{summary.commissionPct}%</strong> (directo a Préstamo) ·
            Gastos de la lancha 100% a cargo de Diego.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="btn-row" style={{ margin: 0, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={'btn small' + (scopeMode === 'all' ? '' : ' secondary')}
              onClick={() => setScopeMode('all')}
            >
              Todo
            </button>
            <button
              type="button"
              className={'btn small' + (scopeMode === 'this_week' ? '' : ' secondary')}
              onClick={() => setScopeMode('this_week')}
            >
              Esta semana
            </button>
            <button
              type="button"
              className={'btn small' + (scopeMode === 'last_week' ? '' : ' secondary')}
              onClick={() => setScopeMode('last_week')}
            >
              Sem. pasada
            </button>
            <button
              type="button"
              className={'btn small' + (scopeMode === 'monthly' || scopeMode === 'annual' ? '' : ' secondary')}
              onClick={() => setScopeMode('monthly')}
            >
              Mes / Año
            </button>
            <button
              type="button"
              className={'btn small' + (scopeMode === 'custom' ? '' : ' secondary')}
              onClick={() => setScopeMode('custom')}
            >
              Rango de fechas
            </button>
          </div>
          {(scopeMode === 'monthly' || scopeMode === 'annual') && (
            <PeriodPicker mode={scopeMode} onModeChange={setScopeMode} value={period} onChange={setPeriod} years={years} />
          )}
          {scopeMode === 'custom' && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="date"
                aria-label="Fecha desde"
                value={customRange.from}
                onChange={(e) => setCustomRange((r) => ({ ...r, from: e.target.value }))}
                style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid var(--border)', fontSize: 13 }}
              />
              <span className="text-muted" style={{ fontSize: 12 }}>al</span>
              <input
                type="date"
                aria-label="Fecha hasta"
                value={customRange.to}
                onChange={(e) => setCustomRange((r) => ({ ...r, to: e.target.value }))}
                style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid var(--border)', fontSize: 13 }}
              />
            </div>
          )}
          <button type="button" className="btn small" disabled={pdfBusy} onClick={handleDownloadPdf}>
            {pdfBusy ? 'Generando…' : '📄 Reporte PDF'}
          </button>
          {canSharePdf && (
            <button type="button" className="btn secondary small" disabled={pdfBusy} onClick={handleSharePdf}>
              📤 Enviar PDF
            </button>
          )}
        </div>
      </div>

      <div className="grid cols-4">
        <StatCard label="Facturación bruta (100%)" value={summary.grossIncome} tone="neutral" />
        <StatCard label={`Tu comisión (${summary.commissionPct}% · Préstamo)`} value={summary.commission} tone="income" />
        <StatCard label="Gastos de la lancha" value={summary.boatExpenses} tone="expense" />
        <StatCard
          label={reserve.totalReserve > 0 ? 'Transferir hoy a Diego' : 'Por pagar a Diego'}
          value={reserve.totalReserve > 0 ? transferablePeriod : summary.ownerDue}
          tone={(reserve.totalReserve > 0 ? transferablePeriod : summary.ownerDue) > 0 ? 'expense' : 'income'}
        />
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="section-title">Resumen visual — {periodMeta.title}</div>
          <div style={{ width: '100%', height: 220 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={barChartData} layout="vertical" margin={{ top: 6, right: 20, left: 10, bottom: 6 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                <XAxis type="number" tickFormatter={(v) => `$${v}`} tick={{ fontSize: 11, fill: '#64748b' }} />
                <YAxis type="category" dataKey="name" width={104} tick={{ fontSize: 12, fill: '#334155' }} />
                <Tooltip formatter={(value) => formatMoney(value)} />
                <Bar dataKey="monto" radius={[0, 6, 6, 0]} barSize={22}>
                  {barChartData.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="card">
          <div className="section-title">Distribución de gastos por categoría</div>
          {summary.expensesByCategory.length === 0 ? (
            <div className="empty-state">Sin gastos registrados en este periodo.</div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ width: 190, height: 210, flexShrink: 0 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={summary.expensesByCategory}
                      dataKey="amount"
                      nameKey="category"
                      cx="50%"
                      cy="50%"
                      innerRadius={48}
                      outerRadius={78}
                      paddingAngle={2}
                    >
                      {summary.expensesByCategory.map((c, idx) => (
                        <Cell key={c.category} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip formatter={(value) => formatMoney(value)} />
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <div style={{ flex: 1, minWidth: 160, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {summary.expensesByCategory.map((c, idx) => (
                  <div key={c.category} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5, gap: 8 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: 2,
                          backgroundColor: CHART_COLORS[idx % CHART_COLORS.length],
                          display: 'inline-block',
                          flexShrink: 0,
                        }}
                      />
                      <strong>{c.category}</strong>
                    </span>
                    <span className="text-muted" style={{ whiteSpace: 'nowrap' }}>
                      {formatMoney(c.amount)} ({c.pctOfExpenses.toFixed(1)}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="section-title">Liquidación a Diego Martini</div>
          <table>
            <tbody>
              <tr>
                <td>Facturación bruta ({summary.perSalida.tripCount} cobro{summary.perSalida.tripCount === 1 ? '' : 's'})</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(summary.grossIncome)}</td>
              </tr>
              <tr>
                <td>Tu comisión ({summary.commissionPct}%)</td>
                <td style={{ textAlign: 'right', color: 'var(--income)', fontWeight: 600 }}>-{formatMoney(summary.commission)}</td>
              </tr>
              <tr>
                <td>Parte de Diego ({100 - summary.commissionPct}%)</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(summary.ownerShare)}</td>
              </tr>
              {summary.ownerReimbursements > 0 && (
                <tr>
                  <td>Abonos / cruces de Diego (sin comisión)</td>
                  <td style={{ textAlign: 'right', fontWeight: 600 }}>+{formatMoney(summary.ownerReimbursements)}</td>
                </tr>
              )}
              <tr>
                <td>Gastos de la lancha (marinos, gasolina, marina, mant.)</td>
                <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>-{formatMoney(summary.boatExpenses)}</td>
              </tr>
              <tr>
                <td>Ganancia neta de Diego</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(summary.ownerNet)}</td>
              </tr>
              <tr>
                <td>Liquidaciones ya entregadas</td>
                <td style={{ textAlign: 'right' }}>-{formatMoney(summary.ownerPaid)}</td>
              </tr>
              <tr>
                <td style={{ fontWeight: 600, borderTop: '2px solid var(--border)' }}>
                  {reserve.totalReserve > 0 ? 'Saldo en custodia de Diego' : 'Saldo por pagar a Diego'}
                </td>
                <td
                  style={{
                    textAlign: 'right',
                    fontWeight: 700,
                    borderTop: '2px solid var(--border)',
                    color: reserve.totalReserve > 0 ? 'var(--text)' : summary.ownerDue > 0 ? 'var(--expense)' : 'var(--income)',
                  }}
                >
                  {formatMoney(summary.ownerDue)}
                </td>
              </tr>
              {reserve.upcomingCount > 0 && (
                <tr>
                  <td>
                    Reserva salidas futuras ({reserve.upcomingCount} salida{reserve.upcomingCount === 1 ? '' : 's'} × {formatMoney(reserve.costCfg.total)})
                    <div className="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                      {reserve.upcomingDates.map((d) => formatDate(d)).join(', ')} · {formatMoney(reserve.costCfg.marino)} marino + {formatMoney(reserve.costCfg.muelle)} muelle + {formatMoney(reserve.costCfg.gasolina)} gas.
                    </div>
                  </td>
                  <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>
                    -{formatMoney(reserve.upcomingReserve)}
                  </td>
                </tr>
              )}
              {reserve.pendingScheduledTotal > 0 && (
                <tr>
                  <td>
                    Gastos pendientes en Pagos (La Bebada)
                    <div className="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                      {reserve.pendingScheduled.map((p) => `${p.title} (${formatMoney(p.remaining)})`).join(' · ')}
                    </div>
                  </td>
                  <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>
                    -{formatMoney(reserve.pendingScheduledTotal)}
                  </td>
                </tr>
              )}
              {reserve.totalReserve > 0 && (
                <tr>
                  <td style={{ fontWeight: 700, borderTop: '2px solid var(--border)' }}>
                    Disponible real para transferir hoy
                  </td>
                  <td
                    style={{
                      textAlign: 'right',
                      fontWeight: 700,
                      borderTop: '2px solid var(--border)',
                      color: transferablePeriod > 0 ? 'var(--expense)' : 'var(--income)',
                    }}
                  >
                    {formatMoney(transferablePeriod)}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="btn-row" style={{ marginTop: 12, flexWrap: 'wrap' }}>
            <button type="button" className="btn small" disabled={pdfBusy} onClick={handleDownloadPdf}>
              {pdfBusy ? 'Generando PDF…' : '📄 Descargar PDF para Diego'}
            </button>
            {canSharePdf && (
              <button type="button" className="btn secondary small" disabled={pdfBusy} onClick={handleSharePdf}>
                📤 Compartir PDF
              </button>
            )}
            <button type="button" className="btn secondary small" onClick={copyWhatsApp}>
              {copied ? '✓ Texto copiado' : '📋 Copiar texto'}
            </button>
            <Link to="/movimientos" className="btn secondary small">
              + Registrar salida o gasto
            </Link>
          </div>
          {pdfMsg && (
            <p className="text-muted" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
              {pdfMsg}
            </p>
          )}
          {reserve.totalReserve > 0 && transferableAllTime <= 0 && allTime.ownerDue > 0 && (
            <p className="text-muted" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
              Los <strong>{formatMoney(allTime.ownerDue)}</strong> en custodia quedan retenidos para cubrir los{' '}
              <strong>{formatMoney(reserve.totalReserve)}</strong> de gastos operativos próximos
              {reserveShortfall > 0
                ? ` (faltan ${formatMoney(reserveShortfall)} que se cubrirán al cobrar el saldo restante)`
                : ''}
              . Así solo transfieres a Diego su ganancia neta al cerrar las salidas.
            </p>
          )}
          {scopeMode !== 'all' && allTime.ownerDue !== summary.ownerDue && (
            <p className="text-muted" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
              Saldo acumulado histórico en custodia: <strong>{formatMoney(allTime.ownerDue)}</strong>
              {reserve.totalReserve > 0 ? ` · Transferir hoy: ${formatMoney(transferableAllTime)}` : ''}.
            </p>
          )}
        </div>

        <form className="card" onSubmit={handlePayDiego}>
          <div className="section-title">Registrar pago / liquidación a Diego</div>
          <p className="text-muted" style={{ fontSize: 13, marginTop: -6 }}>
            Cuando le transfieras a Diego su ganancia semanal o mensual, anótalo aquí para descontarlo de su saldo pendiente.
          </p>
          <div className="form-grid">
            <div className="field">
              <label>Monto (USD)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                placeholder={transferableAllTime > 0 ? transferableAllTime.toFixed(2) : '0.00'}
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
                placeholder="Ej: Liquidación semana 1 dic"
                value={payForm.note}
                onChange={(e) => setPayForm((f) => ({ ...f, note: e.target.value }))}
              />
            </div>
          </div>
          <div className="btn-row" style={{ marginTop: 12 }}>
            <button type="submit" className="btn" disabled={payBusy || !(Number(payForm.amount) > 0)}>
              {payBusy ? 'Guardando…' : 'Registrar pago a Diego'}
            </button>
            {transferableAllTime > 0 && (
              <button
                type="button"
                className="btn secondary small"
                onClick={() => setPayForm((f) => ({ ...f, amount: transferableAllTime.toFixed(2) }))}
              >
                Poner disponible ({formatMoney(transferableAllTime)})
              </button>
            )}
          </div>
          {payMsg && (
            <p className="text-muted" style={{ fontSize: 13, marginTop: 8, marginBottom: 0 }}>
              {payMsg}
            </p>
          )}
        </form>
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="section-title">Rendimiento por salida</div>
          <table>
            <tbody>
              <tr>
                <td>Salidas registradas</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{summary.perSalida.tripCount}</td>
              </tr>
              <tr>
                <td>Ingreso promedio por salida</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(summary.perSalida.avgGross)}</td>
              </tr>
              <tr>
                <td>Gasto promedio por salida</td>
                <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>
                  -{formatMoney(summary.perSalida.avgExpense)}
                </td>
              </tr>
              <tr>
                <td>Ganancia neta Diego por salida</td>
                <td style={{ textAlign: 'right', color: 'var(--income)', fontWeight: 600 }}>
                  {formatMoney(summary.perSalida.avgOwnerNet)}
                </td>
              </tr>
              <tr>
                <td>% de gastos sobre facturación</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{summary.perSalida.expensePct.toFixed(1)}%</td>
              </tr>
              <tr>
                <td>Margen neto de Diego</td>
                <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--income)' }}>
                  {summary.perSalida.ownerMarginPct.toFixed(1)}%
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="card">
          <div className="section-title">Gastos de la lancha por categoría</div>
          {summary.expensesByCategory.length === 0 ? (
            <div className="empty-state">Sin gastos registrados en este periodo.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Categoría</th>
                    <th style={{ textAlign: 'right' }}>Monto</th>
                    <th style={{ textAlign: 'right' }}>% gastos</th>
                    <th style={{ textAlign: 'right' }}>% fact.</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.expensesByCategory.map((c) => (
                    <tr key={c.category}>
                      <td style={{ fontWeight: 600 }}>{c.category}</td>
                      <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>-{formatMoney(c.amount)}</td>
                      <td style={{ textAlign: 'right' }}>{c.pctOfExpenses.toFixed(1)}%</td>
                      <td style={{ textAlign: 'right' }}>{summary.grossIncome > 0 ? `${c.pctOfGross.toFixed(1)}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="section-title">Desglose por método de pago</div>
        {summary.byMethod.length === 0 ? (
          <div className="empty-state">Sin movimientos en este periodo.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Método</th>
                  <th style={{ textAlign: 'right' }}>Cobrado (100%)</th>
                  <th style={{ textAlign: 'right' }}>Tu {summary.commissionPct}%</th>
                  <th style={{ textAlign: 'right' }}>Diego {100 - summary.commissionPct}%</th>
                  <th style={{ textAlign: 'right' }}>Gastos</th>
                  <th style={{ textAlign: 'right' }}>Entregado</th>
                  <th style={{ textAlign: 'right' }}>Neto Diego</th>
                </tr>
              </thead>
              <tbody>
                {summary.byMethod.map((m) => (
                  <tr key={m.method}>
                    <td style={{ fontWeight: 600 }}>{METHOD_LABELS[m.method] || m.method}</td>
                    <td style={{ textAlign: 'right' }}>{formatMoney(m.grossIncome)}</td>
                    <td style={{ textAlign: 'right', color: 'var(--income)' }}>{formatMoney(m.commission)}</td>
                    <td style={{ textAlign: 'right' }}>{formatMoney(m.ownerShare)}</td>
                    <td style={{ textAlign: 'right', color: 'var(--expense)' }}>-{formatMoney(m.boatExpenses)}</td>
                    <td style={{ textAlign: 'right' }}>-{formatMoney(m.ownerPaid)}</td>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 700,
                        color: m.netDue > 0 ? 'var(--expense)' : 'var(--income)',
                      }}
                    >
                      {formatMoney(m.netDue)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="section-title">Salidas y cobros de La Bebada ({summary.incomes.length})</div>
        {summary.incomes.length === 0 ? (
          <div className="empty-state">
            Todavía no hay cobros de La Bebada en este periodo. Cuando registres un ingreso con unidad <strong>La Bebada</strong> en
            Movimientos (o por Gemini), aparece aquí solo.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Descripción</th>
                  <th>Método</th>
                  <th style={{ textAlign: 'right' }}>Bruto (100%)</th>
                  <th style={{ textAlign: 'right' }}>Tu {summary.commissionPct}%</th>
                  <th style={{ textAlign: 'right' }}>Diego {100 - summary.commissionPct}%</th>
                </tr>
              </thead>
              <tbody>
                {summary.incomes.map((item) => (
                  <tr key={item.mv.id}>
                    <td>{formatDate(item.mv.date)}</td>
                    <td>
                      {item.mv.description}
                      {item.isReimbursement && (
                        <span className="text-muted" style={{ fontSize: 11, marginLeft: 6 }}>
                          (sin comisión)
                        </span>
                      )}
                      {item.mv.note && <div className="text-muted" style={{ fontSize: 12 }}>{item.mv.note}</div>}
                    </td>
                    <td>{METHOD_LABELS[item.mv.method] || item.mv.method}</td>
                    <td style={{ textAlign: 'right', fontWeight: 600 }}>
                      {formatMoney(item.gross)}
                      {item.fxLoss >= 0.01 && (
                        <div className="text-muted" style={{ fontSize: 11, fontWeight: 400 }}>
                          BCV {formatMoney(item.rawGross)} · cambio -{formatMoney(item.fxLoss)}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', color: 'var(--income)', fontWeight: 600 }}>{formatMoney(item.commission)}</td>
                    <td style={{ textAlign: 'right' }}>{formatMoney(item.ownerShare)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="section-title">Gastos de la lancha ({summary.expenses.length})</div>
          {summary.expenses.length === 0 ? (
            <div className="empty-state">Sin gastos registrados para La Bebada en este periodo.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Categoría</th>
                    <th>Descripción</th>
                    <th style={{ textAlign: 'right' }}>Monto</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.expenses.map((e) => (
                    <tr key={e.id}>
                      <td>{formatDate(e.date)}</td>
                      <td>{e.category}</td>
                      <td>
                        {e.description}
                        <div className="text-muted" style={{ fontSize: 12 }}>{METHOD_LABELS[e.method] || e.method}</div>
                      </td>
                      <td style={{ textAlign: 'right', color: 'var(--expense)', fontWeight: 600 }}>-{formatMoney(e.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <div className="section-title">Liquidaciones entregadas a Diego ({summary.payouts.length})</div>
          {summary.payouts.length === 0 ? (
            <div className="empty-state">Aún no se han registrado pagos a Diego en este periodo.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Método</th>
                    <th>Nota</th>
                    <th style={{ textAlign: 'right' }}>Monto</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.payouts.map((p) => (
                    <tr key={p.id}>
                      <td>{formatDate(p.date)}</td>
                      <td>{METHOD_LABELS[p.method] || p.method}</td>
                      <td>{p.note || p.description}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(p.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

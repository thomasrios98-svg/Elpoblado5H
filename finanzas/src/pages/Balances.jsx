import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { httpsCallable } from 'firebase/functions';
import { functionsEu } from '../firebase';
import { useData } from '../context/DataContext';
import StatCard from '../components/StatCard';
import { computeReparto, sectionTotal } from '../lib/reparto';
import { formatMoney } from '../lib/format';
import { REPARTO_ACCOUNTS, REPARTO_SECTIONS } from '../lib/constants';

const r2 = (v) => Math.round(v * 100) / 100;

const BINANCE_ROWS = [
  { id: 'usdt', label: 'USDT (Préstamo)' },
  { id: 'btc', label: 'BTC (Operación)' },
  { id: 'sol', label: 'SOL (Mantenimiento)' },
  { id: 'eth', label: 'ETH (Salario)' },
];

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayDiff(a, b) {
  if (!a || !b) return 999;
  const da = new Date(a + 'T12:00:00');
  const db = new Date(b + 'T12:00:00');
  return Math.abs(Math.round((da - db) / 86400000));
}

export default function Balances() {
  const {
    movements,
    repartoMovs,
    bankAlerts,
    addRepartoMov,
    updateBankAlert,
    loading,
  } = useData();

  const [binanceLive, setBinanceLive] = useState(null);
  const [binanceBusy, setBinanceBusy] = useState(false);
  const [binanceError, setBinanceError] = useState(null);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileMsg, setReconcileMsg] = useState(null);
  const [showAllAlerts, setShowAllAlerts] = useState(false);

  const rep = useMemo(() => computeReparto(movements, repartoMovs), [movements, repartoMovs]);
  const { balances, thirdPartyDue, incomes: repIncomes } = rep;

  const banksTotal = r2(
    Number(balances.bofa6614 || 0) +
      Number(balances.bofa4962 || 0) +
      Number(balances.chase_ops || 0) +
      Number(balances.chase_mant || 0)
  );
  const binanceTotal = r2(
    Number(balances.usdt || 0) +
      Number(balances.btc || 0) +
      Number(balances.sol || 0) +
      Number(balances.eth || 0)
  );
  const bsTotal = r2(Number(balances.banesco || 0));
  const efectivoTotal = r2(Number(balances.efectivo || 0));
  const global = r2(banksTotal + binanceTotal + bsTotal + efectivoTotal);

  const binanceComparison = useMemo(() => {
    if (!binanceLive?.usd) return null;
    const rows = BINANCE_ROWS.map((row) => {
      const appVal = r2(Number(balances[row.id] || 0));
      const realVal = r2(Number(binanceLive.usd[row.id] || 0));
      const diff = r2(realVal - appVal);
      return { ...row, appVal, realVal, diff };
    });
    const hasDiff = rows.some((r) => Math.abs(r.diff) >= 0.02);
    return {
      rows,
      hasDiff,
      totalDiff: r2(Number(binanceLive.totalUsd || 0) - binanceTotal),
    };
  }, [binanceLive, balances, binanceTotal]);

  const handleFetchBinance = useCallback(async () => {
    setBinanceBusy(true);
    setBinanceError(null);
    setReconcileMsg(null);
    try {
      const fn = httpsCallable(functionsEu, 'getBinanceBalances');
      const res = await fn();
      setBinanceLive(res.data);
    } catch (err) {
      setBinanceError(err?.message || 'No se pudo consultar Binance en vivo.');
    } finally {
      setBinanceBusy(false);
    }
  }, []);

  useEffect(() => {
    handleFetchBinance();
  }, [handleFetchBinance]);

  async function handleReconcileBinance() {
    if (!binanceComparison?.hasDiff) return;
    setReconciling(true);
    setReconcileMsg(null);
    try {
      const fecha = todayStr();
      let count = 0;
      for (const row of binanceComparison.rows) {
        if (Math.abs(row.diff) < 0.02) continue;
        const monto = r2(Math.abs(row.diff));
        const isUp = row.diff > 0;
        await addRepartoMov({
          fecha,
          de: isUp ? 'ajuste' : row.id,
          a: isUp ? row.id : 'ajuste',
          monto,
          reponer: false,
          nota: `Cuadre automático Binance en vivo (${row.id.toUpperCase()} real ${formatMoney(row.realVal)})`,
        });
        count++;
      }
      setReconcileMsg(`✅ ${count} cuenta(s) cuadradas con Binance en vivo.`);
    } catch (err) {
      setBinanceError(err?.message || 'Error al cuadrar saldos.');
    } finally {
      setReconciling(false);
    }
  }

  // Detectar si cada alerta bancaria ya aparece en movimientos, repartoMovs o traspasos internos Chase -> BofA
  const enrichedAlerts = useMemo(() => {
    const zelleRepartos = (repIncomes || []).filter((inc) => inc.world === 'zelle');
    const list = (bankAlerts || []).map((a) => {
      const amt = Number(a.amount || 0);
      const matchedMov = (movements || []).find(
        (m) => Math.abs(Number(m.amount || 0) - amt) <= 0.05 && dayDiff(m.date, a.date) <= 2
      );
      const matchedRep = !matchedMov
        ? (repartoMovs || []).find(
            (r) => Math.abs(Number(r.monto || 0) - amt) <= 0.05 && dayDiff(r.fecha, a.date) <= 2
          )
        : null;
      let matchedInternal = null;
      if (!matchedMov && !matchedRep && a.bank === 'bofa' && a.direction === 'in') {
        const inc = zelleRepartos.find((x) => {
          if (dayDiff(x.mv?.date, a.date) > 4) return false;
          const b6614 = r2(Number(x.asign?.bofa6614 || 0));
          const b4962 = r2(Number(x.asign?.bofa4962 || 0));
          const sumBofa = r2(b6614 + b4962);
          return (
            (sumBofa > 0 && Math.abs(sumBofa - amt) <= 0.1) ||
            (b6614 > 0 && Math.abs(b6614 - amt) <= 0.1) ||
            (b4962 > 0 && Math.abs(b4962 - amt) <= 0.1)
          );
        });
        if (inc) {
          matchedInternal = `Traspaso interno de reparto (${inc.mv?.description || inc.mv?.date})`;
        } else if (/thomas\s+rios/i.test(a.counterparty || '')) {
          matchedInternal = 'Traspaso interno propio (Chase → BofA)';
        }
      }
      return {
        ...a,
        matched: Boolean(matchedMov || matchedRep || matchedInternal),
        matchNote: matchedMov
          ? matchedMov.description
          : matchedRep
            ? matchedRep.nota || `${matchedRep.de} → ${matchedRep.a}`
            : matchedInternal,
      };
    });
    return list;
  }, [bankAlerts, movements, repartoMovs, repIncomes]);

  const pendingAlerts = useMemo(
    () => enrichedAlerts.filter((a) => a.status === 'new'),
    [enrichedAlerts]
  );
  const pendingMatchedAlerts = useMemo(
    () => pendingAlerts.filter((a) => a.matched),
    [pendingAlerts]
  );
  const visibleAlerts = showAllAlerts ? enrichedAlerts.slice(0, 25) : pendingAlerts.slice(0, 15);

  async function handleDismissAllMatched() {
    for (const a of pendingMatchedAlerts) {
      await updateBankAlert(a.id, { status: 'dismissed' });
    }
  }

  if (loading) return <div className="empty-state">Cargando saldos…</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Saldos</h1>
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Conectado en vivo a tus cuentas reales de <Link to="/reparto">Reparto</Link>.
          </p>
        </div>
        <Link to="/reparto" className="btn small">
          Ir a Reparto →
        </Link>
      </div>

      <div className="grid cols-4">
        <StatCard label="Bancos USD (BofA + Chase)" value={banksTotal} tone={banksTotal >= 0 ? 'neutral' : 'expense'} />
        <StatCard label="Binance (Cripto)" value={binanceTotal} tone={binanceTotal >= 0 ? 'neutral' : 'expense'} />
        <StatCard label="Bolívares (Bs)" value={bsTotal} tone="neutral" />
        <StatCard label="Efectivo Tucacas" value={efectivoTotal} tone="neutral" />
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="section-title">Dinero disponible global (El Poblado 5H)</div>
        <div className="value neutral" style={{ fontSize: 28, fontWeight: 700 }}>
          {formatMoney(global)}
        </div>
        <p className="text-muted" style={{ margin: '6px 0 0', fontSize: 13 }}>
          Suma de tus 4 potes (Préstamo {formatMoney(sectionTotal(balances, 'pre'))} · Mantenimiento{' '}
          {formatMoney(sectionTotal(balances, 'mant'))} · Salario {formatMoney(sectionTotal(balances, 'sal'))} · Operación{' '}
          {formatMoney(sectionTotal(balances, 'ops'))}).
          {thirdPartyDue > 0 && (
            <>
              {' '}Aparte, en custodia para <strong>Diego · La Bebada</strong>: <strong>{formatMoney(thirdPartyDue)}</strong>.
            </>
          )}
        </p>
      </div>

      {/* BINANCE EN VIVO */}
      <div className="card" style={{ marginTop: 16 }}>
        <div
          className="section-title"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
        >
          <span>🔄 Binance en vivo (solo lectura)</span>
          <button
            type="button"
            className="btn small primary"
            onClick={handleFetchBinance}
            disabled={binanceBusy}
          >
            {binanceBusy ? 'Consultando Binance…' : binanceLive ? 'Actualizar Binance' : 'Consultar Binance en vivo'}
          </button>
        </div>

        {binanceError && (
          <div
            style={{
              marginTop: 10,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'rgba(220, 38, 38, 0.08)',
              color: 'var(--expense)',
              fontSize: 13,
            }}
          >
            {binanceError}
          </div>
        )}

        {reconcileMsg && (
          <div
            style={{
              marginTop: 10,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'rgba(22, 163, 74, 0.1)',
              color: 'var(--income)',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            {reconcileMsg}
          </div>
        )}

        {!binanceLive && !binanceError && (
          <p className="text-muted" style={{ margin: '8px 0 0', fontSize: 13 }}>
            Lee tus saldos reales de Spot + Fondos (P2P) + Simple Earn en Binance con precios en vivo y los compara contra Finanzas.
          </p>
        )}

        {binanceComparison && (
          <div style={{ marginTop: 12 }}>
            <table>
              <thead>
                <tr>
                  <th>Cuenta</th>
                  <th style={{ textAlign: 'right' }}>Finanzas</th>
                  <th style={{ textAlign: 'right' }}>Real Binance</th>
                  <th style={{ textAlign: 'right' }}>Diferencia</th>
                </tr>
              </thead>
              <tbody>
                {binanceComparison.rows.map((r) => (
                  <tr key={r.id}>
                    <td>{r.label}</td>
                    <td style={{ textAlign: 'right' }}>{formatMoney(r.appVal)}</td>
                    <td style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(r.realVal)}</td>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 600,
                        color:
                          Math.abs(r.diff) < 0.02
                            ? 'var(--income)'
                            : r.diff > 0
                              ? 'var(--income)'
                              : 'var(--expense)',
                      }}
                    >
                      {Math.abs(r.diff) < 0.02 ? '✓ $0.00' : `${r.diff > 0 ? '+' : ''}${formatMoney(r.diff)}`}
                    </td>
                  </tr>
                ))}
                <tr style={{ fontWeight: 700 }}>
                  <td>Total 4 cuentas</td>
                  <td style={{ textAlign: 'right' }}>{formatMoney(binanceTotal)}</td>
                  <td style={{ textAlign: 'right' }}>{formatMoney(binanceLive.totalUsd)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {binanceComparison.totalDiff > 0 ? '+' : ''}
                    {formatMoney(binanceComparison.totalDiff)}
                  </td>
                </tr>
              </tbody>
            </table>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 10,
                marginTop: 10,
              }}
            >
              <span className="text-muted" style={{ fontSize: 12 }}>
                BTC {formatMoney(binanceLive.prices?.btc || 0)} · ETH {formatMoney(binanceLive.prices?.eth || 0)} · SOL{' '}
                {formatMoney(binanceLive.prices?.sol || 0)}
                {Number(binanceLive.usd?.usdc || 0) > 0 && ` · USDC aparte: ${formatMoney(binanceLive.usd.usdc)}`}
              </span>
              {binanceComparison.hasDiff && (
                <button
                  type="button"
                  className="btn small"
                  onClick={handleReconcileBinance}
                  disabled={reconciling}
                >
                  {reconciling ? 'Cuadrando…' : '✨ Cuadrar diferencias en Finanzas'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ALERTAS BANCARIAS (CHASE / BOFA) */}
      <div className="card" style={{ marginTop: 16 }}>
        <div
          className="section-title"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
        >
          <span>
            🔔 Alertas bancarias Chase / BofA{' '}
            {pendingAlerts.length > 0 && (
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
                ({pendingAlerts.length} por revisar)
              </span>
            )}
          </span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {pendingMatchedAlerts.length > 0 && !showAllAlerts && (
              <button
                type="button"
                className="btn small"
                onClick={handleDismissAllMatched}
              >
                ✓ Limpiar {pendingMatchedAlerts.length} ya cuadradas
              </button>
            )}
            {enrichedAlerts.length > 0 && (
              <button
                type="button"
                className="btn small"
                onClick={() => setShowAllAlerts((v) => !v)}
              >
                {showAllAlerts ? 'Ver solo pendientes' : `Ver historial (${enrichedAlerts.length})`}
              </button>
            )}
          </div>
        </div>

        {visibleAlerts.length === 0 ? (
          <p className="text-muted" style={{ margin: '8px 0 0', fontSize: 13 }}>
            {enrichedAlerts.length === 0
              ? 'Aún no hay alertas sincronizadas desde Gmail. Activa el script de alertas bancarias en thomasrios98@gmail.com para ver aquí tus Zelle y débitos de Chase y BofA cada 15 min.'
              : '¡Todo al día! No tienes alertas bancarias pendientes por revisar.'}
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
            {visibleAlerts.map((a) => (
              <div
                key={a.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--border)',
                  background: a.status === 'new' ? 'var(--bg-soft, rgba(0,0,0,0.02))' : 'transparent',
                  opacity: a.status === 'new' ? 1 : 0.65,
                }}
              >
                <div style={{ minWidth: 200, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: a.bank === 'chase' ? 'rgba(0, 94, 184, 0.12)' : 'rgba(220, 38, 38, 0.1)',
                        color: a.bank === 'chase' ? '#005eb8' : '#b91c1c',
                      }}
                    >
                      {a.accountLabel || (a.bank === 'chase' ? 'Chase' : 'BofA')}
                    </span>
                    <strong style={{ color: a.direction === 'in' ? 'var(--income)' : 'var(--expense)' }}>
                      {a.direction === 'in' ? '+' : '-'}
                      {formatMoney(a.amount)}
                    </strong>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{a.counterparty || a.subject}</span>
                  </div>
                  <div className="text-muted" style={{ fontSize: 12, marginTop: 3 }}>
                    {a.date} · {a.channel || 'Zelle'} ·{' '}
                    {a.matched ? (
                      <span style={{ color: 'var(--income)', fontWeight: 600 }}>
                        ✓ Ya aparece en Finanzas ({a.matchNote})
                      </span>
                    ) : (
                      <span style={{ color: '#b45309', fontWeight: 600 }}>⚠️ Falta revisar / registrar</span>
                    )}
                  </div>
                </div>
                {a.status === 'new' ? (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => updateBankAlert(a.id, { status: 'dismissed' })}
                  >
                    Listo
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => updateBankAlert(a.id, { status: 'new' })}
                  >
                    Reabrir
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        {REPARTO_SECTIONS.map((sec) => {
          const total = sectionTotal(balances, sec.id);
          const accs = REPARTO_ACCOUNTS.filter((a) => a.sec === sec.id);
          return (
            <div key={sec.id} className="card">
              <div className="section-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{sec.label}</span>
                <strong>{formatMoney(total)}</strong>
              </div>
              <table>
                <tbody>
                  {accs.map((a) => (
                    <tr key={a.id}>
                      <td>{a.label}</td>
                      <td
                        style={{
                          textAlign: 'right',
                          fontWeight: 600,
                          color: (balances[a.id] || 0) < 0 ? 'var(--expense)' : 'inherit',
                        }}
                      >
                        {formatMoney(balances[a.id] || 0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </div>
    </div>
  );
}

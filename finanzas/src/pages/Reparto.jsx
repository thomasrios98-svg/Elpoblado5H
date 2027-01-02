import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { httpsCallable } from 'firebase/functions';
import { functionsEu } from '../firebase';
import { useData } from '../context/DataContext';
import {
  REPARTO,
  REPARTO_ACCOUNTS,
  REPARTO_ACCOUNT_LABELS,
  REPARTO_SECTIONS,
  REPARTO_AJUSTE,
  UNIT_LABELS,
  METHOD_LABELS,
  isThirdPartyUnit,
} from '../lib/constants';
import { formatMoney, formatDate, todayISO } from '../lib/format';
import { computeThirdPartyReserve } from '../lib/calculations';
import { fetchBcvEurRate } from '../lib/exchangeRate';
import {
  allocate,
  BINANCE_BUY_FEE_PCT,
  binanceBuyRate,
  bsConversion,
  CASH_ACC_LABELS,
  CASH_CUSTODIANS,
  computeCashCustodians,
  computeReparto,
  evaluateScheduledPayments,
  fetchParaleloRate,
  nextInterest,
  sectionTotal,
  simulateGroupReparto,
  splitGroupBsConversion,
  weeklyOpsNeed,
} from '../lib/reparto';

const SEC_LABEL = Object.fromEntries(REPARTO_SECTIONS.map((s) => [s.id, s.label]));
const ACC_SEC = Object.fromEntries(REPARTO_ACCOUNTS.map((a) => [a.id, a.sec]));
const ALL_ACCOUNT_LABELS = { ...REPARTO_ACCOUNT_LABELS, ...CASH_ACC_LABELS };

function Move({ acc, amount, why, loan }) {
  return (
    <div className={'rep-move' + (loan ? ' loan' : '')}>
      <span>
        <strong>{REPARTO_ACCOUNT_LABELS[acc]}</strong>
        <span className="rep-why">{why}</span>
      </span>
      <span className="rep-amt">{formatMoney(amount)}</span>
    </div>
  );
}

const COIN_LABELS = { sol: 'SOL', eth: 'ETH', btc: 'BTC' };

function formatCoinsMap(map) {
  if (!map) return '';
  return Object.entries(map)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${COIN_LABELS[k] || k.toUpperCase()} ${formatMoney(v)}`)
    .join(' · ');
}

function ThirdPartyBreakdownItem({ summary, method }) {
  if (!summary) return null;
  const reimbText =
    summary.reimb && summary.reimb.length > 0
      ? summary.reimb.map((r) => `${SEC_LABEL[r.sec] || r.sec} ${formatMoney(r.amount)}`).join(' · ')
      : '';
  return (
    <li>
      <div className="rep-tp-box">
        <div className="rep-tp-head">
          <strong>Desglose La Bebada (Diego · {summary.commissionPct}% / {100 - summary.commissionPct}%)</strong>
          <span>{formatMoney(summary.usdtNet)} {method === 'pago_movil' || method === 'binance' ? 'USDT' : 'USD'}</span>
        </div>
        <div className="rep-tp-row">
          <span>Tu comisión ({summary.commissionPct}%) → Préstamo</span>
          <span>{formatMoney(summary.commission)} <em>(incluida arriba)</em></span>
        </div>
        {summary.reimbTotal > 0 && (
          <div className="rep-tp-row">
            <span>Reembolso de adelantos a Diego ({reimbText})</span>
            <span>{formatMoney(summary.reimbTotal)} <em>(incluido arriba)</em></span>
          </div>
        )}
        <div className="rep-tp-row">
          <span>Parte neta para apartar a Diego</span>
          <span>
            <strong>{formatMoney(summary.ownerNetForDiego)}</strong> · <Link to="/bebada">Ver La Bebada →</Link>
          </span>
        </div>
      </div>
    </li>
  );
}

/** Pasos a seguir para repartir un ingreso (asign = cuenta → monto). */
function Steps({
  method,
  asign,
  extra,
  bs,
  cashOwed,
  compTotal,
  loanRepays,
  thirdParty,
  thirdPartySummary,
  binanceDeferred,
  binanceReleased,
  zellePreMovedTotal = 0,
}) {
  const salWhy = 'Salario' + (extra ? ' (ya llegaste al techo del mes)' : '');
  const repayItems = Array.isArray(loanRepays) && loanRepays.length > 0 ? loanRepays : null;
  const effectiveTpSummary =
    thirdPartySummary ||
    (thirdParty && method !== 'efectivo'
      ? {
          ...thirdParty,
          usdtNet: r2((thirdParty.commission || 0) + (thirdParty.ownerShare || 0)),
        }
      : null);
  if (thirdParty && method === 'efectivo') {
    return (
      <ol className="rep-steps">
        <li>
          Tu comisión ({thirdParty.commissionPct}%) directo a Préstamo:
          <div className="rep-moves">
            <Move
              acc="efectivo"
              amount={thirdParty.commission}
              why="Se compensa a Préstamo en tu próximo cobro digital"
              loan
            />
          </div>
        </li>
        {thirdParty.reimbTotal > 0 && (
          <li>
            Reembolso de gastos que le adelantaste a Diego ({formatMoney(thirdParty.reimbTotal)}):
            <div className="rep-moves">
              {thirdParty.reimb.map((r, idx) => (
                <Move key={idx} acc={r.acc} amount={r.amount} why={`Devolver a ${SEC_LABEL[r.sec]}`} />
              ))}
            </div>
          </li>
        )}
        <li>
          Parte neta para Diego: aparta <strong>{formatMoney(thirdParty.ownerNetForDiego)}</strong> para{' '}
          <Link to="/bebada">La Bebada (Diego)</Link>.
        </li>
      </ol>
    );
  }
  if (method === 'efectivo') {
    const owedTotal = cashOwed ? cashOwed.pre + cashOwed.mant + cashOwed.sal : 0;
    return (
      <ol className="rep-steps">
        <li>Se queda en Tucacas para marinos y gastos de allá.</li>
        {owedTotal > 0 && (
          <li>
            Su parte de Préstamo ({formatMoney(cashOwed.pre)}), Mantenimiento ({formatMoney(cashOwed.mant)}) y Salario (
            {formatMoney(cashOwed.sal)}) se compensa sola de la parte de Operación en tus próximos cobros digitales.
          </li>
        )}
      </ol>
    );
  }
  if (method !== 'pago_movil' && method !== 'binance') {
    return (
      <ol className="rep-steps">
        {compTotal > 0 && (
          <li>
            Incluye {formatMoney(compTotal)} compensados del efectivo que quedó en Tucacas (sale de Operación de este cobro).
          </li>
        )}
        {repayItems && (
          <li>
            Repone préstamo interno:{' '}
            {repayItems.map((r) => `${SEC_LABEL[r.debtor]} → ${SEC_LABEL[r.creditor]} ${formatMoney(r.amount)}`).join(' · ')}.
          </li>
        )}
        {((asign.bofa6614 || 0) + (asign.bofa4962 || 0)) > 0 ? (
          <li>
            Transfiere a BofA en un solo Zelle{' '}
            <strong>{formatMoney((asign.bofa6614 || 0) + (asign.bofa4962 || 0))}</strong> y allí repártelo:
            <div className="rep-moves">
              <Move acc="bofa6614" amount={asign.bofa6614 || 0} why="Préstamo" loan />
              <Move acc="bofa4962" amount={asign.bofa4962 || 0} why={salWhy} />
            </div>
          </li>
        ) : zellePreMovedTotal > 0 ? (
          <li>
            No hace falta transferir a BofA: esos <strong>{formatMoney(zellePreMovedTotal)}</strong> ya salieron directo desde Chase.
          </li>
        ) : null}
        {((asign.chase_mant || 0) + (asign.chase_ops || 0)) > 0 && (
          <li>
            Lo demás queda en Chase ({formatMoney((asign.chase_mant || 0) + (asign.chase_ops || 0))}):
            <div className="rep-moves">
              <Move acc="chase_mant" amount={asign.chase_mant || 0} why="Mantenimiento" />
              <Move acc="chase_ops" amount={asign.chase_ops || 0} why="Operación" />
            </div>
          </li>
        )}
        <ThirdPartyBreakdownItem summary={effectiveTpSummary} method={method} />
      </ol>
    );
  }
  const hasBinanceMoves =
    (asign.usdt || 0) > 0 || (asign.sol || 0) > 0 || (asign.eth || 0) > 0 || (asign.btc || 0) > 0;
  return (
    <ol className="rep-steps">
      {compTotal > 0 && (
        <li>
          Incluye {formatMoney(compTotal)} compensados del efectivo que quedó en Tucacas (sale de Operación de este cobro).
        </li>
      )}
      {repayItems && (
        <li>
          Repone préstamo interno:{' '}
          {repayItems.map((r) => `${SEC_LABEL[r.debtor]} → ${SEC_LABEL[r.creditor]} ${formatMoney(r.amount)}`).join(' · ')}.
        </li>
      )}
      {binanceReleased && (
        <li>
          Se suman montos que esperaban en USDT para pasar el mínimo de $5 en Binance ({formatCoinsMap(binanceReleased)}).
        </li>
      )}
      {binanceDeferred && (
        <li>
          Mínimo de $5 en Binance: queda temporalmente en USDT ({formatCoinsMap(binanceDeferred)}) hasta el próximo cobro en
          Binance/Bs.
        </li>
      )}
      {bs && bs.keepBs > 0 && <li>Quedan/se usaron {bs.keepBs.toLocaleString('es-VE')} Bs en cuenta para gastos en Bs.</li>}
      {bs && bs.convBs > 0 && (
        <li>
          Cambia <strong>{bs.convBs.toLocaleString('es-VE')} Bs</strong> a USDT en Binance en un solo cambio (te llegan unos{' '}
          <strong>{formatMoney(bs.usdtNet)}</strong>).
        </li>
      )}
      {(asign.usdt || 0) < 0 && (
        <li>
          Toma <strong>{formatMoney(Math.abs(asign.usdt))}</strong> de lo que estaba reservado en Binance USDT para completar las
          conversiones.
        </li>
      )}
      {hasBinanceMoves && (
        <li>
          {method === 'pago_movil'
            ? thirdPartySummary
              ? 'En Binance, reparte tus fondos así (ya suma tus lanchas + comisión/reembolsos de La Bebada):'
              : 'En Binance, repártelo así:'
            : 'Desde donde te llegó en Binance, repártelo así:'}
          <div className="rep-moves">
            {(asign.usdt || 0) > 0 && (
              <Move acc="usdt" amount={asign.usdt} why={binanceDeferred ? 'Préstamo + reservas < $5' : 'Préstamo'} loan />
            )}
            {(asign.sol || 0) > 0 && <Move acc="sol" amount={asign.sol} why="Mantenimiento" />}
            {(asign.eth || 0) > 0 && <Move acc="eth" amount={asign.eth} why={salWhy} />}
            {(asign.btc || 0) > 0 && <Move acc="btc" amount={asign.btc} why="Operación" />}
          </div>
        </li>
      )}
      <ThirdPartyBreakdownItem summary={effectiveTpSummary} method={method} />
    </ol>
  );
}

const r2 = (v) => Math.round(v * 100) / 100;

function applyZellePreMoved(asign, zellePreMoved) {
  if (!asign || !zellePreMoved || !(zellePreMoved.total > 0)) {
    return { asign, deducted6614: 0, deducted4962: 0, deductedTotal: 0 };
  }
  const b6614 = Number(asign.bofa6614 || 0);
  const b4962 = Number(asign.bofa4962 || 0);
  const deducted6614 = r2(Math.min(b6614, Number(zellePreMoved.bofa6614 || 0)));
  const deducted4962 = r2(Math.min(b4962, Number(zellePreMoved.bofa4962 || 0)));
  const deductedTotal = r2(deducted6614 + deducted4962);
  if (!(deductedTotal > 0)) {
    return { asign, deducted6614: 0, deducted4962: 0, deductedTotal: 0 };
  }
  return {
    asign: {
      ...asign,
      bofa6614: r2(b6614 - deducted6614),
      bofa4962: r2(b4962 - deducted4962),
    },
    deducted6614,
    deducted4962,
    deductedTotal,
  };
}

/** Un cobro por repartir. Los de Bs sin tasa Binance la piden aquí, al repartir. */
function PendingItem({ item, rates, autoSpentBs, zellePreMoved, onDone }) {
  const { mv } = item;
  const needsRate = mv.method === 'pago_movil' && !(mv.reparto && typeof mv.reparto.usdtNet === 'number');
  const [bcv, setBcv] = useState(() => (mv.reparto?.bcv ? String(mv.reparto.bcv) : ''));
  const [binance, setBinance] = useState('');
  const [keepBs, setKeepBs] = useState(() => (mv.reparto?.keepBs ? String(mv.reparto.keepBs) : ''));
  const [keepBsEdited, setKeepBsEdited] = useState(() => Boolean(mv.reparto?.keepBs));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (needsRate && !bcv && rates.bcv) setBcv(rates.bcv.toFixed(2));
  }, [needsRate, bcv, rates.bcv]);
  useEffect(() => {
    if (needsRate && !binance && rates.paralelo) setBinance(binanceBuyRate(rates.paralelo).toFixed(2));
  }, [needsRate, binance, rates.paralelo]);
  useEffect(() => {
    if (needsRate && !keepBsEdited && autoSpentBs?.usd > 0 && Number(bcv) > 0) {
      setKeepBs(r2(autoSpentBs.usd * Number(bcv)).toFixed(2));
    }
  }, [needsRate, keepBsEdited, autoSpentBs?.usd, bcv]);

  // Bs recibidos = monto en Bs guardado si existe, o USD registrado × tasa BCV.
  const totalBs = mv.reparto?.bs || Number(mv.amount) * Number(bcv);
  const conv = needsRate
    ? bsConversion({ bs: totalBs, bcv: Number(bcv), binance: Number(binance), keepBs })
    : null;
  const shown = needsRate
    ? conv
      ? allocate({
          method: mv.method,
          base: conv.usdtNet + conv.keepUsd,
          keepUsd: conv.keepUsd,
          salarioMes: item.salarioMesAntes,
          pendingComp: item.compAntes,
          pendingLoans: item.loansAntes,
          unit: mv.unit,
          pendingThirdPartyAdv: item.thirdPartyAdvAntes,
          pendingBinance: item.binanceAntes,
        })
      : null
    : item;
  const bsInfo = needsRate
    ? conv
    : mv.reparto
      ? { keepBs: mv.reparto.keepBs || 0, convBs: (mv.reparto.bs || 0) - (mv.reparto.keepBs || 0), usdtNet: mv.reparto.usdtNet }
      : null;

  const zelleAdj =
    mv.method === 'zelle' && shown ? applyZellePreMoved(shown.asign, zellePreMoved) : null;
  const displayAsign = zelleAdj ? zelleAdj.asign : shown?.asign;
  const netBofa = displayAsign ? r2((displayAsign.bofa6614 || 0) + (displayAsign.bofa4962 || 0)) : 0;

  async function done() {
    setBusy(true);
    try {
      const appliedIds = zelleAdj?.deductedTotal > 0 ? zellePreMoved?.ids || [] : [];
      await onDone(mv, conv, appliedIds);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rep-pending">
      <div className="rep-sec-head">
        <span>
          {formatDate(mv.date)} · {UNIT_LABELS[mv.unit] || mv.unit} · {METHOD_LABELS[mv.method] || mv.method} ·{' '}
          {formatMoney(mv.amount)}
        </span>
        <button className="btn small" onClick={done} disabled={busy || (needsRate && !conv)}>
          {busy ? 'Guardando…' : 'Ya lo repartí'}
        </button>
      </div>
      <div className="text-muted" style={{ fontSize: 12 }}>{mv.description}</div>
      {needsRate && (
        <div className="form-grid">
          <div className="field">
            <label>Tasa BCV Euro</label>
            <input type="number" min="0" step="0.01" value={bcv} onChange={(e) => setBcv(e.target.value)} placeholder="Consultando…" />
          </div>
          <div className="field">
            <label>Tasa Binance al cambiar</label>
            <input type="number" min="0" step="0.01" value={binance} onChange={(e) => setBinance(e.target.value)} placeholder="Bs por USDT" />
            <span className="rep-hint">
              {rates.paralelo
                ? `Paralelo ${rates.paralelo.toFixed(2)} + ${BINANCE_BUY_FEE_PCT}% = ${binanceBuyRate(rates.paralelo).toFixed(2)}`
                : 'Escríbela'}
            </span>
          </div>
          <div className="field">
            <label>Bs usados o que dejo en cuenta (Bs)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={keepBs}
              onChange={(e) => {
                setKeepBsEdited(true);
                setKeepBs(e.target.value);
              }}
              placeholder="0"
            />
            {autoSpentBs?.usd > 0 && (
              <span className="rep-hint">
                Auto-descontado: {formatMoney(autoSpentBs.usd)} (ya usados de tu saldo en Bs)
              </span>
            )}
          </div>
        </div>
      )}
      {needsRate && conv && (
        <div className={'rep-note ' + (conv.perdida >= 0.01 ? 'warn' : 'ok')}>
          {conv.bs.toLocaleString('es-VE')} Bs
          {conv.keepBs > 0 ? ` (${conv.keepBs.toLocaleString('es-VE')} Bs en cuenta · quedan ${conv.convBs.toLocaleString('es-VE')} Bs para Binance)` : ''}.{' '}
          {conv.convBs <= 0
            ? 'Todo se queda en cuenta (Bs), no hace falta cambiar a Binance.'
            : conv.perdida >= 0.01
              ? `Al cambiar los ${conv.convBs.toLocaleString('es-VE')} Bs se pierden ${formatMoney(conv.perdida)} (${conv.perdidaPct.toFixed(1)}%): se registra como gasto "Diferencia cambiaria" y en Binance se reparten ${formatMoney(conv.usdtNet)}.`
              : `No se pierde nada en el cambio; en Binance se reparten ${formatMoney(conv.usdtNet)}.`}
        </div>
      )}
      {zelleAdj?.deductedTotal > 0 && (
        <div className="rep-note ok">
          Ya salieron <strong>{formatMoney(zelleAdj.deductedTotal)}</strong> directo desde Chase antes de repartir
          {zellePreMoved?.notes?.length ? ` (${zellePreMoved.notes.join('; ')})` : ''}. Te quedan{' '}
          <strong>{formatMoney(netBofa)}</strong> reales por transferir a BofA.
        </div>
      )}
      {shown && (
        <Steps
          method={mv.method}
          asign={displayAsign}
          extra={shown.extra}
          bs={bsInfo}
          cashOwed={shown.cashOwed}
          compTotal={shown.compTotal}
          loanRepays={shown.loanRepays}
          thirdParty={shown.thirdParty}
          binanceDeferred={shown.binanceDeferred}
          binanceReleased={shown.binanceReleased}
          zellePreMovedTotal={zelleAdj?.deductedTotal || 0}
        />
      )}
    </div>
  );
}

/** Varios cobros pendientes del mismo método (incluyendo propios + La Bebada) agrupados en una sola transacción. */
function PendingGroup({ items, method, rates, autoSpentBs, zellePreMoved, movements, repartoMovs, onDoneGroup, onSplit }) {
  // Orden cronológico para simular y guardar en el mismo orden que `computeReparto`.
  const ordered = useMemo(() => items.slice().reverse(), [items]);
  const ownItems = useMemo(() => ordered.filter((i) => !isThirdPartyUnit(i.mv.unit)), [ordered]);
  const tpItems = useMemo(() => ordered.filter((i) => isThirdPartyUnit(i.mv.unit)), [ordered]);
  const isMixed = ownItems.length > 0 && tpItems.length > 0;
  const ownAmount = r2(ownItems.reduce((s, i) => s + Number(i.mv.amount || 0), 0));
  const tpAmount = r2(tpItems.reduce((s, i) => s + Number(i.mv.amount || 0), 0));

  const needsRate =
    method === 'pago_movil' &&
    ordered.some((i) => !(i.mv.reparto && typeof i.mv.reparto.usdtNet === 'number'));
  const totalAmount = r2(ordered.reduce((s, i) => s + Number(i.mv.amount || 0), 0));

  const [bcv, setBcv] = useState(() => {
    const existing = ordered.find((i) => i.mv.reparto?.bcv)?.mv.reparto?.bcv;
    return existing ? String(existing) : '';
  });
  const [binance, setBinance] = useState('');
  const [keepBs, setKeepBs] = useState('');
  const [keepBsEdited, setKeepBsEdited] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (needsRate && !bcv && rates.bcv) setBcv(rates.bcv.toFixed(2));
  }, [needsRate, bcv, rates.bcv]);
  useEffect(() => {
    if (needsRate && !binance && rates.paralelo) setBinance(binanceBuyRate(rates.paralelo).toFixed(2));
  }, [needsRate, binance, rates.paralelo]);
  useEffect(() => {
    if (needsRate && !keepBsEdited && autoSpentBs?.usd > 0 && Number(bcv) > 0) {
      setKeepBs(r2(autoSpentBs.usd * Number(bcv)).toFixed(2));
    }
  }, [needsRate, keepBsEdited, autoSpentBs?.usd, bcv]);

  const totalBs = ordered.reduce((s, i) => s + (i.mv.reparto?.bs || Number(i.mv.amount || 0) * Number(bcv || 0)), 0);
  const conv = useMemo(
    () => (needsRate ? bsConversion({ bs: totalBs, bcv: Number(bcv), binance: Number(binance), keepBs }) : null),
    [needsRate, totalBs, bcv, binance, keepBs]
  );

  const shown = useMemo(() => {
    if (needsRate && !conv) return null;
    return simulateGroupReparto(ordered, movements, repartoMovs, conv);
  }, [needsRate, conv, ordered, movements, repartoMovs]);

  const bsInfo = needsRate
    ? conv
    : method === 'pago_movil'
      ? {
          keepBs: r2(ordered.reduce((s, i) => s + (i.mv.reparto?.keepBs || 0), 0)),
          convBs: r2(ordered.reduce((s, i) => s + Math.max(0, (i.mv.reparto?.bs || 0) - (i.mv.reparto?.keepBs || 0)), 0)),
          usdtNet: r2(ordered.reduce((s, i) => s + (i.mv.reparto?.usdtNet || 0), 0)),
        }
      : null;

  const split = shown?.split || null;
  const ownFxLoss = split ? split.ownPerdida : conv?.perdida || 0;
  const zelleAdj =
    method === 'zelle' && shown ? applyZellePreMoved(shown.asign, zellePreMoved) : null;
  const displayAsign = zelleAdj ? zelleAdj.asign : shown?.asign;
  const netBofa = displayAsign ? r2((displayAsign.bofa6614 || 0) + (displayAsign.bofa4962 || 0)) : 0;

  async function done() {
    setBusy(true);
    try {
      const appliedIds = zelleAdj?.deductedTotal > 0 ? zellePreMoved?.ids || [] : [];
      await onDoneGroup(ordered, conv, appliedIds);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rep-pending">
      <div className="rep-sec-head">
        <span>
          <strong>
            {ordered.length} cobros juntos · {METHOD_LABELS[method] || method} · {formatMoney(totalAmount)}
          </strong>
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button type="button" className="btn secondary small" onClick={onSplit} disabled={busy}>
            Separar
          </button>
          <button className="btn small" onClick={done} disabled={busy || (needsRate && !conv)}>
            {busy ? 'Guardando…' : `Ya los repartí (${ordered.length})`}
          </button>
        </div>
      </div>
      {isMixed ? (
        <div className="rep-grp-list">
          <div className="rep-grp-sub">
            <div className="rep-grp-sub-head">
              Tus unidades ({ownItems.length} · {formatMoney(ownAmount)})
            </div>
            {ownItems.map((i) => (
              <div key={i.mv.id}>
                • {formatDate(i.mv.date)} · {UNIT_LABELS[i.mv.unit] || i.mv.unit} · {formatMoney(i.mv.amount)} — {i.mv.description}
              </div>
            ))}
          </div>
          <div className="rep-grp-sub tp">
            <div className="rep-grp-sub-head">
              La Bebada · 80/20 ({tpItems.length} · {formatMoney(tpAmount)})
            </div>
            {tpItems.map((i) => (
              <div key={i.mv.id}>
                • {formatDate(i.mv.date)} · {UNIT_LABELS[i.mv.unit] || i.mv.unit} · {formatMoney(i.mv.amount)} — {i.mv.description}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="text-muted" style={{ fontSize: 12, marginTop: 4 }}>
          {ordered.map((i) => (
            <div key={i.mv.id}>
              • {formatDate(i.mv.date)} · {UNIT_LABELS[i.mv.unit] || i.mv.unit} · {formatMoney(i.mv.amount)} — {i.mv.description}
            </div>
          ))}
        </div>
      )}
      {needsRate && (
        <div className="form-grid" style={{ marginTop: 8 }}>
          <div className="field">
            <label>Tasa BCV Euro</label>
            <input type="number" min="0" step="0.01" value={bcv} onChange={(e) => setBcv(e.target.value)} placeholder="Consultando…" />
          </div>
          <div className="field">
            <label>Tasa Binance al cambiar</label>
            <input type="number" min="0" step="0.01" value={binance} onChange={(e) => setBinance(e.target.value)} placeholder="Bs por USDT" />
            <span className="rep-hint">
              {rates.paralelo
                ? `Paralelo ${rates.paralelo.toFixed(2)} + ${BINANCE_BUY_FEE_PCT}% = ${binanceBuyRate(rates.paralelo).toFixed(2)}`
                : 'Escríbela'}
            </span>
          </div>
          <div className="field">
            <label>Bs usados o que dejo en cuenta (Bs)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              value={keepBs}
              onChange={(e) => {
                setKeepBsEdited(true);
                setKeepBs(e.target.value);
              }}
              placeholder="0"
            />
            {autoSpentBs?.usd > 0 && (
              <span className="rep-hint">
                Auto-descontado: {formatMoney(autoSpentBs.usd)} (ya usados de tu saldo en Bs{isMixed ? ' · se aplica a tus unidades' : ''})
              </span>
            )}
          </div>
        </div>
      )}
      {needsRate && conv && (
        <div className={'rep-note ' + (ownFxLoss >= 0.01 ? 'warn' : 'ok')}>
          {conv.bs.toLocaleString('es-VE')} Bs
          {conv.keepBs > 0 ? ` (${conv.keepBs.toLocaleString('es-VE')} Bs en cuenta · quedan ${conv.convBs.toLocaleString('es-VE')} Bs para Binance)` : ''}.{' '}
          {conv.convBs <= 0 ? (
            'Todo se queda en cuenta (Bs), no hace falta cambiar a Binance.'
          ) : isMixed && split ? (
            <>
              En un solo cambio recibes <strong>{formatMoney(conv.usdtNet)} USDT</strong> ({formatMoney(split.ownUsdtNet)} tuyos +{' '}
              {formatMoney(split.tpUsdtNet)} La Bebada).{' '}
              {ownFxLoss >= 0.01
                ? `Diferencia cambiaria solo de tus unidades: ${formatMoney(ownFxLoss)} (La Bebada se reparte directo sobre sus ${formatMoney(split.tpUsdtNet)} USDT netos).`
                : 'Sin pérdida cambiaria en tus unidades.'}
            </>
          ) : !shown?.hasOwn ? (
            `Al cambiar los ${conv.convBs.toLocaleString('es-VE')} Bs recibes ${formatMoney(conv.usdtNet)} USDT netos para repartir 80/20 en La Bebada (sin cargo cambiario a tus unidades propias).`
          ) : ownFxLoss >= 0.01 ? (
            `Al cambiar los ${conv.convBs.toLocaleString('es-VE')} Bs se pierden ${formatMoney(ownFxLoss)} (${conv.perdidaPct.toFixed(1)}%): se registra un gasto "Diferencia cambiaria" y en Binance se reparten ${formatMoney(conv.usdtNet)} de una sola vez.`
          ) : (
            `No se pierde nada en el cambio; en Binance se reparten ${formatMoney(conv.usdtNet)} de una sola vez.`
          )}
        </div>
      )}
      {zelleAdj?.deductedTotal > 0 && (
        <div className="rep-note ok">
          Ya salieron <strong>{formatMoney(zelleAdj.deductedTotal)}</strong> directo desde Chase antes de repartir
          {zellePreMoved?.notes?.length ? ` (${zellePreMoved.notes.join('; ')})` : ''}. Te quedan{' '}
          <strong>{formatMoney(netBofa)}</strong> reales por transferir a BofA.
        </div>
      )}
      {shown && (
        <Steps
          method={method}
          asign={displayAsign}
          extra={shown.extra}
          bs={bsInfo}
          cashOwed={null}
          compTotal={shown.compTotal}
          loanRepays={shown.loanRepays}
          thirdParty={null}
          thirdPartySummary={shown.thirdPartySummary}
          binanceDeferred={shown.binanceDeferred}
          binanceReleased={shown.binanceReleased}
          zellePreMovedTotal={zelleAdj?.deductedTotal || 0}
        />
      )}
    </div>
  );
}

export default function Reparto() {
  const {
    movements,
    repartoMovs,
    repartoError,
    scheduledPayments,
    addMovement,
    updateMovement,
    addRepartoMov,
    updateRepartoMov,
    deleteRepartoMov,
    loading,
  } = useData();
  const today = todayISO();
  const [mv, setMv] = useState({
    de: 'bofa6614',
    a: 'bofa4962',
    monto: '',
    fecha: todayISO(),
    nota: '',
    reponer: false,
    fromPendingZelle: false,
    cashHolder: 'richard',
  });
  const [mvMsg, setMvMsg] = useState('');
  const [showHandoff, setShowHandoff] = useState(false);
  const [expandedCustodian, setExpandedCustodian] = useState(null);
  const [handoff, setHandoff] = useState({
    de: 'cash_rafael',
    a: 'cash_thomas',
    monto: '',
    fecha: todayISO(),
    nota: '',
  });
  const [handoffMsg, setHandoffMsg] = useState('');
  const [rates, setRates] = useState({});
  const [doneMsg, setDoneMsg] = useState('');
  const [splitMethods, setSplitMethods] = useState({});
  const [binanceLive, setBinanceLive] = useState(null);

  const fetchBinanceLive = useCallback(async () => {
    try {
      const fn = httpsCallable(functionsEu, 'getBinanceBalances');
      const res = await fn();
      setBinanceLive(res.data);
    } catch {
      // Silencioso en Reparto si aún no hay conexión o llaves
    }
  }, []);

  useEffect(() => {
    fetchBinanceLive();
  }, [fetchBinanceLive]);

  const {
    balances,
    incomes,
    expenses,
    salByMonth,
    salSpentByMonth,
    pendingComp,
    pendingCompTotal,
    pendingLoans,
    pendingLoansTotal,
    thirdPartyDue,
    pendingBinance,
    pendingBinanceTotal,
  } = useMemo(
    () => computeReparto(movements, repartoMovs),
    [movements, repartoMovs]
  );
  const bebadaReserve = useMemo(
    () => computeThirdPartyReserve(movements, scheduledPayments, 'bebada', today),
    [movements, scheduledPayments, today]
  );
  const bebadaTransferable = Math.max(0, Math.round((thirdPartyDue - bebadaReserve.totalReserve) * 100) / 100);
  const pending = incomes
    .filter((i) => !i.mv.repartido && i.mv.method !== 'efectivo' && !i.passThrough)
    .slice()
    .reverse();
  const needsRates = pending.some(
    (i) => i.mv.method === 'pago_movil' && !(i.mv.reparto && typeof i.mv.reparto.usdtNet === 'number')
  );

  // Tasas solo si hay cobros en Bs sin tasa Binance.
  useEffect(() => {
    if (!needsRates || rates.loaded) return;
    setRates((r) => ({ ...r, loaded: true }));
    fetchBcvEurRate()
      .then((d) => setRates((r) => ({ ...r, bcv: Number(d.rate) || null })))
      .catch(() => {});
    fetchParaleloRate()
      .then((p) => setRates((r) => ({ ...r, paralelo: p.rate })))
      .catch(() => {});
  }, [needsRates, rates.loaded]);

  // Pagos semanales (marinos, muelle, gasolina): promedio de las últimas 4 semanas.
  const weekly = useMemo(() => weeklyOpsNeed(movements, today), [movements, today]);
  const scheduledEval = useMemo(
    () => evaluateScheduledPayments(scheduledPayments, balances, weekly),
    [scheduledPayments, balances, weekly]
  );

  const ni = nextInterest(today);
  const totals = Object.fromEntries(REPARTO_SECTIONS.map((s) => [s.id, sectionTotal(balances, s.id)]));
  const curMonth = today.slice(0, 7);
  const salMes = salByMonth[curMonth] || 0;
  const salGastadoMes = Math.max(0, salSpentByMonth[curMonth] || 0);
  const salDiffMes = r2(salMes - salGastadoMes);
  const opsShort = weekly - totals.ops;

  async function markDone(m, conv, appliedPreMovedIds = []) {
    if (conv) {
      await updateMovement(m.id, {
        repartido: true,
        reparto: {
          bs: conv.bs,
          bcv: conv.bcv,
          binance: conv.binance,
          keepBs: conv.keepBs,
          keepUsd: conv.keepUsd,
          usdtNet: conv.usdtNet,
        },
      });
      // En unidades de terceros (La Bebada), la diferencia cambiaria Bs → USDT ya se
      // refleja dividiendo 80/20 sobre los USDT netos recibidos; no debe cargarse como gasto general propio.
      if (conv.perdida >= 0.01 && !isThirdPartyUnit(m.unit)) {
        await addMovement({
          type: 'expense',
          date: m.date,
          amount: conv.perdida,
          method: 'pago_movil',
          description: `Diferencia cambiaria BCV → Binance (${m.description})`,
          note: `${conv.convBs.toLocaleString('es-VE')} Bs cambiados: BCV ${conv.bcv} vs Binance ${conv.binance}`,
          category: 'Diferencia cambiaria',
          scope: 'general',
          unit: null,
        });
      }
    } else {
      await updateMovement(m.id, { repartido: true });
    }
    for (const rid of appliedPreMovedIds) {
      await updateRepartoMov(rid, { pendingZelleApplied: true });
    }
    setDoneMsg(`Repartido: ${m.description}.`);
  }

  async function markGroupDone(items, conv, appliedPreMovedIds = []) {
    const split = conv ? splitGroupBsConversion(items, conv) : null;
    if (conv && split) {
      const partById = new Map(split.parts.map((p) => [p.id, p]));
      for (const item of items) {
        const m = item.mv;
        const p = partById.get(m.id);
        if (!p) continue;
        await updateMovement(m.id, {
          repartido: true,
          reparto: {
            bs: p.bs,
            bcv: p.bcv,
            binance: p.binance,
            keepBs: p.keepBs,
            keepUsd: p.keepUsd,
            usdtNet: p.usdtNet,
          },
        });
      }
      // Diferencia cambiaria solo sobre unidades propias (en La Bebada el 80/20 ya va sobre sus USDT netos).
      if (split.ownPerdida >= 0.01 && split.ownCount > 0) {
        const ownItems = items.filter((i) => !isThirdPartyUnit(i.mv.unit));
        const latestDate = ownItems[ownItems.length - 1].mv.date;
        const labels = ownItems.map((i) => UNIT_LABELS[i.mv.unit] || i.mv.unit).join(' + ');
        await addMovement({
          type: 'expense',
          date: latestDate,
          amount: split.ownPerdida,
          method: 'pago_movil',
          description: `Diferencia cambiaria BCV → Binance (${labels})`,
          note: `${split.ownConvBs.toLocaleString('es-VE')} Bs propios cambiados juntos: BCV ${conv.bcv} vs Binance ${conv.binance}`,
          category: 'Diferencia cambiaria',
          scope: 'general',
          unit: null,
        });
      }
    } else {
      for (const i of items) {
        await updateMovement(i.mv.id, { repartido: true });
      }
    }
    for (const rid of appliedPreMovedIds) {
      await updateRepartoMov(rid, { pendingZelleApplied: true });
    }
    setDoneMsg(`Repartidos juntos (${items.length} cobros).`);
  }

  // Calcula cuántos USD de los cobros pendientes en Pago Móvil ya NO están disponibles
  // en la cuenta de Bolívares (porque ya se gastaron antes de repartirlos). Usar el saldo
  // real de `balances.banesco` evita volver a descontar gastos del mismo día que ya fueron
  // absorbidos en un reparto anterior.
  const pendingBsExpenses = useMemo(() => {
    const pendingBs = pending.filter((i) => i.mv.method === 'pago_movil');
    if (pendingBs.length === 0) return { usd: 0 };
    const totalPendingBs = r2(pendingBs.reduce((s, i) => s + Number(i.mv.amount || 0), 0));
    const availableBs = Math.max(0, Number(balances.banesco || 0));
    const usd = r2(Math.min(totalPendingBs, Math.max(0, totalPendingBs - availableBs)));
    return { usd };
  }, [pending, balances.banesco]);

  // Agrupa cobros pendientes del mismo método (incluyendo propios + La Bebada)
  // para hacer un solo cambio en Binance / una sola transferencia manteniendo el orden por origen.
  const pendingDisplay = useMemo(() => {
    const groups = new Map();
    const out = [];
    for (const item of pending) {
      const m = item.mv.method;
      const groupable = m !== 'efectivo' && !splitMethods[m];
      if (!groupable) {
        out.push({ kind: 'single', key: item.mv.id, item });
        continue;
      }
      if (!groups.has(m)) {
        const bucket = { kind: 'group', key: 'grp_' + m, method: m, items: [] };
        groups.set(m, bucket);
        out.push(bucket);
      }
      groups.get(m).items.push(item);
    }
    return out.map((entry) =>
      entry.kind === 'group' && entry.items.length === 1
        ? { kind: 'single', key: entry.items[0].mv.id, item: entry.items[0] }
        : entry
    );
  }, [pending, splitMethods]);

  // Reparte el auto-descuento de gastos en Bs una sola vez entre tarjetas de Pago Móvil
  // (priorizando cobros propios sobre unidades de terceros como La Bebada) sin duplicarlo.
  const autoSpentByKey = useMemo(() => {
    const map = {};
    let rem = pendingBsExpenses.usd;
    if (!(rem > 0)) return map;
    const bsEntries = pendingDisplay
      .filter((e) => (e.kind === 'group' ? e.method === 'pago_movil' : e.item.mv.method === 'pago_movil'))
      .sort((a, b) => {
        const aThird = a.kind === 'single' && Boolean(a.item.thirdParty) ? 1 : 0;
        const bThird = b.kind === 'single' && Boolean(b.item.thirdParty) ? 1 : 0;
        return aThird - bThird;
      });
    for (const e of bsEntries) {
      if (!(rem > 0)) break;
      const cap =
        e.kind === 'group'
          ? r2(e.items.reduce((s, i) => s + Number(i.mv.amount || 0), 0))
          : r2(Number(e.item.mv.amount || 0));
      const take = r2(Math.min(rem, cap));
      if (take > 0) {
        map[e.key] = { usd: take, count: pendingBsExpenses.count };
        rem = r2(rem - take);
      }
    }
    return map;
  }, [pendingDisplay, pendingBsExpenses]);

  // Movimientos de fondos Zelle que ya salieron directo desde Chase (antes de bajar a BofA).
  const zellePreMovedPool = useMemo(() => {
    const matching = repartoMovs.filter(
      (r) => r.fromPendingZelle && !r.pendingZelleApplied && (r.de === 'bofa6614' || r.de === 'bofa4962')
    );
    let bofa6614 = 0;
    let bofa4962 = 0;
    const ids = [];
    const notes = [];
    for (const r of matching) {
      const m = Number(r.monto || 0);
      if (!(m > 0)) continue;
      if (r.de === 'bofa6614') bofa6614 = r2(bofa6614 + m);
      if (r.de === 'bofa4962') bofa4962 = r2(bofa4962 + m);
      ids.push(r.id);
      if (r.nota) notes.push(r.nota.split('(')[0].trim());
    }
    return { bofa6614, bofa4962, total: r2(bofa6614 + bofa4962), ids, notes };
  }, [repartoMovs]);

  const zellePreMovedByKey = useMemo(() => {
    const map = {};
    let rem6614 = zellePreMovedPool.bofa6614;
    let rem4962 = zellePreMovedPool.bofa4962;
    if (!(rem6614 > 0 || rem4962 > 0)) return map;
    const zelleEntries = pendingDisplay.filter((e) =>
      e.kind === 'group' ? e.method === 'zelle' : e.item.mv.method === 'zelle'
    );
    for (const e of zelleEntries) {
      if (!(rem6614 > 0 || rem4962 > 0)) break;
      const items = e.kind === 'group' ? e.items : [e.item];
      const cap6614 = r2(items.reduce((s, i) => s + Number(i.asign?.bofa6614 || 0), 0));
      const cap4962 = r2(items.reduce((s, i) => s + Number(i.asign?.bofa4962 || 0), 0));
      const take6614 = r2(Math.min(rem6614, cap6614));
      const take4962 = r2(Math.min(rem4962, cap4962));
      if (take6614 > 0 || take4962 > 0) {
        map[e.key] = {
          bofa6614: take6614,
          bofa4962: take4962,
          total: r2(take6614 + take4962),
          ids: zellePreMovedPool.ids,
          notes: zellePreMovedPool.notes,
        };
        rem6614 = r2(rem6614 - take6614);
        rem4962 = r2(rem4962 - take4962);
      }
    }
    return map;
  }, [pendingDisplay, zellePreMovedPool]);

  const pendingZelle = useMemo(() => pending.filter((i) => i.mv.method === 'zelle'), [pending]);

  // Monto neto de Zelle todavía sentado en Chase esperando bajarse a BofA 6614 / BofA 4962.
  const pendingToBofa = useMemo(() => {
    if (pendingZelle.length === 0) return { bofa6614: 0, bofa4962: 0, total: 0 };
    const gross6614 = r2(pendingZelle.reduce((s, i) => s + Number(i.asign?.bofa6614 || 0), 0));
    const gross4962 = r2(pendingZelle.reduce((s, i) => s + Number(i.asign?.bofa4962 || 0), 0));
    const bofa6614 = Math.max(0, r2(gross6614 - zellePreMovedPool.bofa6614));
    const bofa4962 = Math.max(0, r2(gross4962 - zellePreMovedPool.bofa4962));
    return { bofa6614, bofa4962, total: r2(bofa6614 + bofa4962) };
  }, [pendingZelle, zellePreMovedPool]);

  const cashCustodians = useMemo(
    () => computeCashCustodians(movements, repartoMovs),
    [movements, repartoMovs]
  );

  const canReponer = mv.de !== REPARTO_AJUSTE && ACC_SEC[mv.de] && ACC_SEC[mv.a] && ACC_SEC[mv.de] !== ACC_SEC[mv.a];
  const canFromPendingZelle =
    pendingZelle.length > 0 && (mv.de === 'bofa6614' || mv.de === 'bofa4962');
  const involvesEfectivo = mv.de === 'efectivo' || mv.a === 'efectivo';

  async function handleMove(e) {
    e.preventDefault();
    const monto = Number(mv.monto);
    if (!(monto > 0) || mv.de === mv.a) return;
    try {
      const payload = {
        fecha: mv.fecha,
        de: mv.de,
        a: mv.a,
        monto: Number(monto.toFixed(2)),
        reponer: Boolean(canReponer && mv.reponer),
        nota: mv.nota.trim() || null,
      };
      if (canFromPendingZelle && mv.fromPendingZelle) {
        payload.fromPendingZelle = true;
        payload.pendingZelleApplied = false;
      }
      if (involvesEfectivo && mv.cashHolder) {
        payload.cashHolder = mv.cashHolder;
      }
      await addRepartoMov(payload);
      setMv((m) => ({ ...m, monto: '', nota: '', reponer: false, fromPendingZelle: false }));
      setMvMsg('Anotado.');
    } catch (err) {
      setMvMsg('No se pudo anotar: ' + err.message);
    }
  }

  async function handleHandoff(e) {
    e.preventDefault();
    const monto = Number(handoff.monto);
    if (!(monto > 0) || handoff.de === handoff.a) return;
    const fromLabel = CASH_CUSTODIANS.find((c) => c.accId === handoff.de)?.label || handoff.de;
    const toLabel = CASH_CUSTODIANS.find((c) => c.accId === handoff.a)?.label || handoff.a;
    try {
      await addRepartoMov({
        fecha: handoff.fecha,
        de: handoff.de,
        a: handoff.a,
        monto: Number(monto.toFixed(2)),
        reponer: false,
        nota: handoff.nota.trim() || `Entrega de efectivo: ${fromLabel} → ${toLabel}`,
      });
      setHandoff((h) => ({ ...h, monto: '', nota: '' }));
      setHandoffMsg('Entrega registrada.');
    } catch (err) {
      setHandoffMsg('No se pudo registrar: ' + err.message);
    }
  }

  async function handleDeleteMove(id) {
    if (window.confirm('¿Borrar este movimiento entre cuentas?')) await deleteRepartoMov(id);
  }

  const displayBalances = useMemo(() => {
    if (!binanceLive?.usd) return balances;
    return {
      ...balances,
      usdt: r2(Number(binanceLive.usd.usdt ?? balances.usdt)),
      btc: r2(Number(binanceLive.usd.btc ?? balances.btc)),
      sol: r2(Number(binanceLive.usd.sol ?? balances.sol)),
      eth: r2(Number(binanceLive.usd.eth ?? balances.eth)),
    };
  }, [balances, binanceLive]);

  const displayTotals = useMemo(
    () => Object.fromEntries(REPARTO_SECTIONS.map((s) => [s.id, sectionTotal(displayBalances, s.id)])),
    [displayBalances]
  );

  if (loading) return <div className="empty-state">Cargando datos…</div>;

  return (
    <div>
      <div className="page-header">
        <h1>Reparto</h1>
      </div>
      <p className="text-muted rep-intro">
        Cada cobro se reparte igual, entre por donde entre: préstamo {REPARTO.pct.pre}% · mantenimiento {REPARTO.pct.mant}% ·
        salario {REPARTO.pct.sal}% · operación {REPARTO.pct.ops}%. Los cobros y gastos se registran en{' '}
        <Link to="/movimientos">Movimientos</Link> y aquí aparecen solos. Cuenta todo lo que tenga fecha desde el 26/11/2026.
      </p>

      {repartoError && (
        <div className="rep-note warn">
          No se pudieron leer los movimientos entre cuentas ({repartoError.code || repartoError.message}).
        </div>
      )}

      <div className="rep-top">
        <div className="card">
          <div
            className="section-title"
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          >
            <span>Por repartir {pending.length > 0 && `(${pending.length})`}</span>
            {Object.values(splitMethods).some(Boolean) && (
              <button
                type="button"
                className="btn secondary small"
                onClick={() => setSplitMethods({})}
              >
                Agrupar de nuevo
              </button>
            )}
          </div>
          {pending.length === 0 ? (
            <div className="empty-state">
              Nada pendiente. Cuando registres un cobro en Movimientos, aparece aquí con lo que tienes que mover a cada cuenta.
            </div>
          ) : (
            pendingDisplay.map((entry) =>
              entry.kind === 'group' ? (
                <PendingGroup
                  key={entry.key}
                  items={entry.items}
                  method={entry.method}
                  rates={rates}
                  autoSpentBs={entry.method === 'pago_movil' ? autoSpentByKey[entry.key] || null : null}
                  zellePreMoved={entry.method === 'zelle' ? zellePreMovedByKey[entry.key] || null : null}
                  movements={movements}
                  repartoMovs={repartoMovs}
                  onDoneGroup={markGroupDone}
                  onSplit={() => setSplitMethods((s) => ({ ...s, [entry.method]: true }))}
                />
              ) : (
                <PendingItem
                  key={entry.key}
                  item={entry.item}
                  rates={rates}
                  autoSpentBs={entry.item.mv.method === 'pago_movil' ? autoSpentByKey[entry.key] || null : null}
                  zellePreMoved={entry.item.mv.method === 'zelle' ? zellePreMovedByKey[entry.key] || null : null}
                  onDone={markDone}
                />
              )
            )
          )}
          {doneMsg && <p className="text-muted" style={{ fontSize: 13, marginBottom: 0 }}>{doneMsg}</p>}
        </div>

        <div className="card">
          <div
            className="section-title"
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          >
            <span>Saldos</span>
            {binanceLive && (
              <span className="text-muted" style={{ fontSize: 12, fontWeight: 500 }}>
                🟢 Binance en vivo
              </span>
            )}
          </div>
          <div className="rep-sections">
            {REPARTO_SECTIONS.map((s) => (
              <div key={s.id} className={'rep-sec' + (s.id === 'pre' ? ' loan' : '')}>
                <div className="rep-sec-head">
                  <span>{s.label}</span>
                  <strong>{formatMoney(displayTotals[s.id])}</strong>
                </div>
                {s.id === 'pre' && (
                  <div className="rep-bar" role="img" aria-label={`Ahorrado ${formatMoney(displayTotals.pre)} de ${formatMoney(REPARTO.prestamoMeta)}`}>
                    <i style={{ width: Math.max(0, Math.min(100, (displayTotals.pre / REPARTO.prestamoMeta) * 100)) + '%' }} />
                  </div>
                )}
                {REPARTO_ACCOUNTS.filter((a) => a.sec === s.id).map((a) => (
                  <div key={a.id}>
                    <div className="rep-acc">
                      <span>{a.label}</span>
                      <span>{formatMoney(displayBalances[a.id])}</span>
                    </div>
                    {a.id === 'bofa6614' && pendingToBofa.bofa6614 > 0 && (
                      <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                        <span>↳ Hoy en BofA 6614</span>
                        <span>
                          {formatMoney(r2((displayBalances.bofa6614 || 0) - pendingToBofa.bofa6614))} (+{' '}
                          {formatMoney(pendingToBofa.bofa6614)} en Chase)
                        </span>
                      </div>
                    )}
                    {a.id === 'bofa4962' && pendingToBofa.bofa4962 > 0 && (
                      <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                        <span>↳ Hoy en BofA 4962</span>
                        <span>
                          {formatMoney(r2((displayBalances.bofa4962 || 0) - pendingToBofa.bofa4962))} (+{' '}
                          {formatMoney(pendingToBofa.bofa4962)} en Chase)
                        </span>
                      </div>
                    )}
                    {a.id === 'efectivo' && (
                      <>
                        <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                          <span>↳ Sr. Rafael (Apto 5H)</span>
                          <span>{formatMoney(cashCustodians.balances.rafael)}</span>
                        </div>
                        <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                          <span>↳ Richard (Lanchas)</span>
                          <span>{formatMoney(cashCustodians.balances.richard)}</span>
                        </div>
                        {Math.abs(cashCustodians.balances.thomas) >= 0.01 && (
                          <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                            <span>↳ Thomas (En mano)</span>
                            <span>{formatMoney(cashCustodians.balances.thomas)}</span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ))}
                {s.id === 'pre' && (
                  <>
                    <div className="rep-acc"><span>Falta para {formatMoney(REPARTO.prestamoMeta)}</span><span>{formatMoney(Math.max(0, REPARTO.prestamoMeta - displayTotals.pre))}</span></div>
                    <div className="rep-acc"><span>Próximo interés ({formatMoney(REPARTO.interes)})</span><span>{formatDate(ni.date)} · {ni.days} d</span></div>
                  </>
                )}
                {s.id === 'sal' && (
                  <div className="rep-sal-cmp">
                    <div className="rep-acc">
                      <span>Ganado este mes</span>
                      <span>{formatMoney(salMes)} / {formatMoney(REPARTO.salarioTecho)}</span>
                    </div>
                    <div className="rep-acc">
                      <span>Gastado este mes</span>
                      <span>{formatMoney(salGastadoMes)}</span>
                    </div>
                    <div className="rep-acc">
                      <span>{salDiffMes >= 0 ? 'Disponible del mes' : 'Exceso del mes'}</span>
                      <span className={salDiffMes >= 0 ? 'rep-pos' : 'rep-neg'}>
                        {salDiffMes >= 0 ? '+' : '-'}{formatMoney(Math.abs(salDiffMes))}
                      </span>
                    </div>
                  </div>
                )}
                {s.id === 'ops' && pendingToBofa.total > 0 && (
                  <div className="rep-acc" style={{ fontSize: 11.5, opacity: 0.85 }}>
                    <span>↳ Hoy en Chase (total)</span>
                    <span>
                      {formatMoney(r2((displayBalances.chase_ops || 0) + (displayBalances.chase_mant || 0) + pendingToBofa.total))} (
                      {formatMoney(r2((displayBalances.chase_ops || 0) + (displayBalances.chase_mant || 0)))} base +{' '}
                      {formatMoney(pendingToBofa.total)} a BofA)
                    </span>
                  </div>
                )}
                {s.id === 'ops' && weekly > 0 && (
                  <div className="rep-acc"><span>Pagos semanales típicos</span><span>{formatMoney(weekly)}</span></div>
                )}
              </div>
            ))}
          </div>
          {scheduledEval.readyCount > 0 && (
            <div className="rep-note ok">
              🟢 Ya puedes pagar <strong>{scheduledEval.readyCount}</strong> pago
              {scheduledEval.readyCount === 1 ? '' : 's'} programado{scheduledEval.readyCount === 1 ? '' : 's'} (
              <strong>{formatMoney(scheduledEval.readyTotal)}</strong>) sin tocar tu colchón semanal.{' '}
              <Link to="/pagos">Ir a Pagos →</Link>
            </div>
          )}
          {thirdPartyDue > 0 && (
            <div className={bebadaTransferable > 0 ? 'rep-note warn' : 'rep-note ok'}>
              En custodia para <strong>Diego · La Bebada</strong>: <strong>{formatMoney(thirdPartyDue)}</strong> (fuera de tus 4 potes)
              {bebadaReserve.totalReserve > 0 ? (
                <>
                  {' '}· Reservado para gastos operativos ({bebadaReserve.upcomingCount > 0 ? `${bebadaReserve.upcomingCount} salida${bebadaReserve.upcomingCount === 1 ? '' : 's'} futura${bebadaReserve.upcomingCount === 1 ? '' : 's'}` : 'gastos pendientes'}:{' '}
                  <strong>{formatMoney(bebadaReserve.totalReserve)}</strong>) →{' '}
                  <strong>Transferir hoy a Diego: {formatMoney(bebadaTransferable)}</strong>.{' '}
                </>
              ) : (
                '. '
              )}
              <Link to="/bebada">Ver detalle →</Link>
            </div>
          )}
          {thirdPartyDue < 0 && (
            <div className="rep-note ok">
              <strong>Diego (La Bebada)</strong> te debe <strong>{formatMoney(Math.abs(thirdPartyDue))}</strong> por gastos
              adelantados. Se te devuelve solo en el próximo cobro de La Bebada. <Link to="/bebada">Ver detalle →</Link>
            </div>
          )}
          {pendingBinanceTotal > 0 && (
            <div className="rep-note ok">
              En Binance USDT hay <strong>{formatMoney(pendingBinanceTotal)}</strong> esperando llegar a $5.00 por moneda para
              convertir ({formatCoinsMap(pendingBinance)}). Se suma solo en tu próximo cobro en Binance/Bs.
            </div>
          )}
          {pendingCompTotal > 0 && (
            <div className="rep-note ok">
              Por compensar de efectivo en Tucacas: <strong>{formatMoney(pendingCompTotal)}</strong> (Préstamo{' '}
              {formatMoney(pendingComp.pre)} · Mant. {formatMoney(pendingComp.mant)} · Salario {formatMoney(pendingComp.sal)}). Se
              descuenta solo de Operación en tus próximos cobros digitales.
            </div>
          )}
          {pendingLoansTotal > 0 && (
            <div className="rep-note warn">
              Por reponer entre potes:{' '}
              {pendingLoans
                .map((l) => `${SEC_LABEL[l.debtor]} debe ${formatMoney(l.amount)} a ${SEC_LABEL[l.creditor]}`)
                .join(' · ')}
              . Se devuelve solo en tus próximos cobros digitales.
            </div>
          )}
          {weekly > 0 && (
            <div className={'rep-note ' + (opsShort > 0 ? 'warn' : 'ok')}>
              Marinos, muelle y gasolina te cuestan unos {formatMoney(weekly)} por semana (promedio de las últimas 4).{' '}
              {opsShort > 0
                ? `En operación hay ${formatMoney(totals.ops)}: faltan ${formatMoney(opsShort)} para el pago del lunes. No los saques del préstamo.`
                : `En operación hay ${formatMoney(totals.ops)}: alcanza para el pago del lunes.`}
            </div>
          )}
          {ni.days <= 7 && (
            <div className="rep-note warn">
              El {formatDate(ni.date)} toca pagar {formatMoney(REPARTO.interes)} de interés desde Binance USDT o BofA 6614. Regístralo
              en Movimientos como gasto con categoría Intereses.
            </div>
          )}
          <p className="text-muted" style={{ fontSize: 12, marginBottom: 0 }}>
            Los gastos de Movimientos se descuentan solos: efectivo de Tucacas; Bs de Bolívares (Bs) si hay saldo sin cambiar a Binance y el
            resto automático de Binance; Binance y Zelle de la sección según la categoría (Mantenimiento/Reparaciones/Limpieza → mantenimiento,
            Intereses/Pago de préstamo → préstamo, "salario" → salario, lo demás → operación).
          </p>
        </div>
      </div>

      <div className="card">
        <div
          className="section-title"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
        >
          <span>Efectivo en mano · {formatMoney(cashCustodians.total)}</span>
          <button
            type="button"
            className="btn secondary small"
            onClick={() => {
              setShowHandoff((s) => !s);
              setHandoffMsg('');
            }}
          >
            {showHandoff ? 'Cerrar entrega' : 'Registrar entrega'}
          </button>
        </div>
        <p className="text-muted" style={{ fontSize: 12.5, marginTop: -4, marginBottom: 6 }}>
          Efectivo del <strong>Apartamento 5H</strong> va automático con <strong>Sr. Rafael</strong> y efectivo de{' '}
          <strong>Lanchas</strong> con <strong>Richard</strong>. Cuando te entreguen efectivo (o se lo pasen entre ellos), anótalo en{' '}
          <em>Registrar entrega</em>.
        </p>
        <div className="cash-grid">
          {CASH_CUSTODIANS.map((c) => {
            const bal = cashCustodians.balances[c.id] || 0;
            const list = cashCustodians.entries[c.id] || [];
            const isOpen = expandedCustodian === c.id;
            return (
              <div key={c.id} className="cash-tile">
                <div className="cash-tile-head">
                  <strong>{c.label}</strong>
                  <span className="cash-tile-role">{c.role}</span>
                </div>
                <div className="cash-tile-amt">{formatMoney(bal)}</div>
                {list.length > 0 && (
                  <button
                    type="button"
                    className="btn secondary small"
                    style={{ justifySelf: 'start' }}
                    onClick={() => setExpandedCustodian(isOpen ? null : c.id)}
                  >
                    {isOpen ? 'Ocultar detalle' : `Ver movimientos (${list.length})`}
                  </button>
                )}
                {isOpen && (
                  <div className="cash-list">
                    {list.slice(0, 12).map((item) => (
                      <div key={item.id} className="cash-row" title={item.label}>
                        <span>
                          {formatDate(item.date)} · {item.label}
                        </span>
                        <span style={{ color: item.amount >= 0 ? 'var(--income)' : 'var(--expense)' }}>
                          {item.amount >= 0 ? '+' : '-'}
                          {formatMoney(Math.abs(item.amount))}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {showHandoff && (
          <form className="cash-handoff" onSubmit={handleHandoff}>
            <div className="form-grid">
              <div className="field">
                <label>Quién entrega</label>
                <select value={handoff.de} onChange={(e) => setHandoff({ ...handoff, de: e.target.value })}>
                  {CASH_CUSTODIANS.map((c) => (
                    <option key={c.accId} value={c.accId}>
                      {c.label} ({c.role}) · {formatMoney(cashCustodians.balances[c.id] || 0)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Quién recibe</label>
                <select value={handoff.a} onChange={(e) => setHandoff({ ...handoff, a: e.target.value })}>
                  {CASH_CUSTODIANS.map((c) => (
                    <option key={c.accId} value={c.accId}>
                      {c.label} ({c.role})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Monto (USD)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={handoff.monto}
                  onChange={(e) => setHandoff({ ...handoff, monto: e.target.value })}
                  placeholder="0.00"
                />
              </div>
              <div className="field">
                <label>Fecha</label>
                <input
                  type="date"
                  value={handoff.fecha}
                  onChange={(e) => setHandoff({ ...handoff, fecha: e.target.value })}
                />
              </div>
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <label>Nota (opcional)</label>
                <input
                  type="text"
                  value={handoff.nota}
                  onChange={(e) => setHandoff({ ...handoff, nota: e.target.value })}
                  placeholder="Ej: Sr. Rafael me entregó efectivo de Kimberly"
                />
              </div>
            </div>
            {handoff.de === handoff.a && (
              <p style={{ color: 'var(--expense)', fontSize: 13 }}>Elige dos personas distintas.</p>
            )}
            <div className="btn-row" style={{ marginTop: 10 }}>
              <button
                type="submit"
                className="btn small"
                disabled={!(Number(handoff.monto) > 0) || handoff.de === handoff.a}
              >
                Guardar entrega
              </button>
              {handoffMsg && <span className="text-muted" style={{ fontSize: 13 }}>{handoffMsg}</span>}
            </div>
          </form>
        )}
      </div>

      <form className="card" onSubmit={handleMove}>
        <div className="section-title">Moví plata entre cuentas</div>
        <p className="text-muted" style={{ fontSize: 13, marginTop: -6 }}>
          Por ejemplo, lo que sobró de operación al préstamo, o de SOL a Bolívares (Bs) para pagar una reparación en Bs. Para cargar plata que ya tenías, elige "Saldo inicial / ajuste" como origen.
        </p>
        <div className="form-grid">
          <div className="field">
            <label>De</label>
            <select value={mv.de} onChange={(e) => setMv({ ...mv, de: e.target.value })}>
              <option value={REPARTO_AJUSTE}>Saldo inicial / ajuste (plata que ya tenías)</option>
              {REPARTO_ACCOUNTS.map((a) => (
                <option key={a.id} value={a.id}>{a.label} · {SEC_LABEL[a.sec]}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>A</label>
            <select value={mv.a} onChange={(e) => setMv({ ...mv, a: e.target.value })}>
              <option value={REPARTO_AJUSTE}>Ajuste / retiro (bajar saldo)</option>
              {REPARTO_ACCOUNTS.map((a) => (
                <option key={a.id} value={a.id}>{a.label} · {SEC_LABEL[a.sec]}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Monto (USD)</label>
            <input type="number" min="0" step="0.01" value={mv.monto} onChange={(e) => setMv({ ...mv, monto: e.target.value })} />
          </div>
          <div className="field">
            <label>Fecha</label>
            <input type="date" value={mv.fecha} onChange={(e) => setMv({ ...mv, fecha: e.target.value })} />
          </div>
          {involvesEfectivo && (
            <div className="field" style={{ gridColumn: '1 / -1' }}>
              <label>{mv.de === 'efectivo' ? '¿De quién salió el efectivo?' : '¿Quién recibió el efectivo?'}</label>
              <select value={mv.cashHolder} onChange={(e) => setMv({ ...mv, cashHolder: e.target.value })}>
                {CASH_CUSTODIANS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label} ({c.role}) · {formatMoney(cashCustodians.balances[c.id] || 0)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label>Nota (opcional)</label>
            <input type="text" value={mv.nota} onChange={(e) => setMv({ ...mv, nota: e.target.value })} />
          </div>
          {canReponer && (
            <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={mv.reponer}
                onChange={(e) => setMv({ ...mv, reponer: e.target.checked })}
              />
              <span>
                Reponer automáticamente en próximos cobros ({SEC_LABEL[ACC_SEC[mv.a]]} le devolverá esto a{' '}
                {SEC_LABEL[ACC_SEC[mv.de]]})
              </span>
            </label>
          )}
          {canFromPendingZelle && (
            <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={mv.fromPendingZelle}
                onChange={(e) => setMv({ ...mv, fromPendingZelle: e.target.checked })}
              />
              <span>Salió directo desde Chase (descontar del Zelle pendiente por bajar a BofA)</span>
            </label>
          )}
        </div>
        {mv.de === mv.a && <p style={{ color: 'var(--expense)', fontSize: 13 }}>Elige dos cuentas distintas.</p>}
        <div className="btn-row" style={{ marginTop: 12 }}>
          <button type="submit" className="btn" disabled={!(Number(mv.monto) > 0) || mv.de === mv.a}>Anotar</button>
          {mvMsg && <span className="text-muted" style={{ fontSize: 13 }}>{mvMsg}</span>}
        </div>
      </form>

      <div className="card">
        <div className="section-title">Desde el 26/11/2026</div>
        {incomes.length + expenses.length + repartoMovs.length === 0 ? (
          <div className="empty-state">Todavía no hay nada. El primer cobro que registres en Movimientos aparece aquí.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Qué</th>
                  <th>Cuentas</th>
                  <th>Monto</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {[
                  ...incomes.map((i) => ({ key: 'i' + i.mv.id, date: i.mv.date, kind: 'in', i })),
                  ...expenses.map((x) => ({ key: 'e' + x.mv.id, date: x.mv.date, kind: 'out', x })),
                  ...repartoMovs.map((t) => ({ key: 't' + t.id, date: t.fecha, kind: 'mv', t })),
                ]
                  .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
                  .slice(0, 80)
                  .map((row) => (
                    <tr key={row.key}>
                      <td>{formatDate(row.date)}</td>
                      {row.kind === 'in' && (
                        <>
                          <td>
                            <span className="badge income">Entró</span> {row.i.mv.description}
                            {!row.i.mv.repartido && row.i.mv.method !== 'efectivo' && <span className="badge general" style={{ marginLeft: 6 }}>Por repartir</span>}
                          </td>
                          <td>{Object.entries(row.i.asign).map(([k, v]) => `${ALL_ACCOUNT_LABELS[k] || k} ${formatMoney(v)}`).join(' · ')}</td>
                          <td>{formatMoney(row.i.mv.amount)}</td>
                          <td></td>
                        </>
                      )}
                      {row.kind === 'out' && (
                        <>
                          <td><span className="badge expense">Salió</span> {row.x.mv.description}</td>
                          <td>{ALL_ACCOUNT_LABELS[row.x.acc] || row.x.acc} ({SEC_LABEL[ACC_SEC[row.x.acc]]})</td>
                          <td>{formatMoney(row.x.mv.amount)}</td>
                          <td></td>
                        </>
                      )}
                      {row.kind === 'mv' && (
                        <>
                          <td>
                            <span className="badge general">
                              {row.t.de in CASH_ACC_LABELS || row.t.a in CASH_ACC_LABELS
                                ? 'Entrega efectivo'
                                : row.t.de === REPARTO_AJUSTE || row.t.a === REPARTO_AJUSTE
                                  ? 'Ajuste'
                                  : row.t.reponer
                                    ? 'Préstamo interno'
                                    : 'Movió'}
                            </span>{' '}
                            {row.t.nota || ''}
                          </td>
                          <td>{ALL_ACCOUNT_LABELS[row.t.de] || row.t.de} → {ALL_ACCOUNT_LABELS[row.t.a] || row.t.a}</td>
                          <td>{formatMoney(row.t.monto)}</td>
                          <td><button className="btn danger small" onClick={() => handleDeleteMove(row.t.id)}>Borrar</button></td>
                        </>
                      )}
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-muted" style={{ fontSize: 12, marginBottom: 0 }}>
          Los cobros y gastos se editan o borran en Movimientos. Aquí solo se borran los movimientos entre cuentas.
        </p>
      </div>
    </div>
  );
}

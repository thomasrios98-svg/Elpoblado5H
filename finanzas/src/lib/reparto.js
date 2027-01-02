import { addDays, differenceInCalendarDays, format, parseISO, subDays } from 'date-fns';
import {
  REPARTO,
  REPARTO_ACCOUNTS,
  isThirdPartyUnit,
  isThirdPartyReimbursement,
  isPassThroughIncome,
  unitCommissionPct,
} from './constants.js';

const START_MS = Date.parse(REPARTO.start);
const r2 = (v) => Math.round(v * 100) / 100;

/** Mundo de cada método de pago: Binance (incluye Bs), bancos (Zelle) o efectivo. */
export function worldOf(method) {
  if (method === 'pago_movil') return 'bs';
  if (method === 'binance') return 'binance';
  if (method === 'efectivo') return 'efectivo';
  return 'zelle'; // zelle y tarjeta internacional
}

const WORLD_ACCOUNT = {
  binance: { pre: 'usdt', mant: 'sol', sal: 'eth', ops: 'btc' },
  zelle: { pre: 'bofa6614', mant: 'chase_mant', sal: 'bofa4962', ops: 'chase_ops' },
};

const ACC_SEC = Object.fromEntries(REPARTO_ACCOUNTS.map((a) => [a.id, a.sec]));

/** Toma hasta `availOps` para saldar lo pendiente de compensar por efectivo en Tucacas. */
function takeCompensation(pendingComp, availOps) {
  const empty = { comp: { pre: 0, mant: 0, sal: 0 }, total: 0 };
  if (!pendingComp || !(availOps > 0)) return empty;
  const keys = ['pre', 'mant', 'sal'].filter((k) => (pendingComp[k] || 0) > 0);
  const owedTotal = r2(keys.reduce((s, k) => s + pendingComp[k], 0));
  if (!(owedTotal > 0)) return empty;

  if (availOps >= owedTotal) {
    const comp = {
      pre: r2(pendingComp.pre || 0),
      mant: r2(pendingComp.mant || 0),
      sal: r2(pendingComp.sal || 0),
    };
    return { comp, total: r2(comp.pre + comp.mant + comp.sal) };
  }

  const comp = { pre: 0, mant: 0, sal: 0 };
  const ratio = availOps / owedTotal;
  let used = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (i === keys.length - 1) {
      comp[k] = r2(Math.min(pendingComp[k], Math.max(0, availOps - used)));
    } else {
      comp[k] = r2(Math.min(pendingComp[k], pendingComp[k] * ratio));
    }
    used = r2(used + comp[k]);
  }
  return { comp, total: used };
}

/** Agrega o netea una deuda interna (`debtor` debe `amount` a `creditor`). */
function addInternalDebt(loans, debtor, creditor, amount) {
  let rem = r2(amount);
  if (!(rem > 0) || !debtor || !creditor || debtor === creditor) return;
  // Si existía deuda en sentido contrario, primero se netea.
  const opp = loans.find((l) => l.debtor === creditor && l.creditor === debtor);
  if (opp && opp.amount > 0) {
    const net = r2(Math.min(opp.amount, rem));
    opp.amount = r2(opp.amount - net);
    rem = r2(rem - net);
  }
  if (rem > 0) {
    const same = loans.find((l) => l.debtor === debtor && l.creditor === creditor);
    if (same) same.amount = r2(same.amount + rem);
    else loans.push({ debtor, creditor, amount: rem });
  }
  for (let i = loans.length - 1; i >= 0; i--) {
    if (!(loans[i].amount > 0)) loans.splice(i, 1);
  }
}

/** Reduce una deuda interna (`debtor` paga `amount` a `creditor`). */
function reduceInternalDebt(loans, debtor, creditor, amount) {
  const amt = r2(amount);
  if (!(amt > 0)) return;
  const entry = loans.find((l) => l.debtor === debtor && l.creditor === creditor);
  if (!entry) return;
  entry.amount = r2(Math.max(0, entry.amount - amt));
  if (!(entry.amount > 0)) {
    const idx = loans.indexOf(entry);
    if (idx >= 0) loans.splice(idx, 1);
  }
}

/** Aplica devoluciones automáticas de préstamos entre potes usando lo que entra a cada pote. */
function applyLoanRepayments(secAmt, pendingLoans) {
  const repays = [];
  if (!Array.isArray(pendingLoans) || pendingLoans.length === 0) return repays;
  for (const loan of pendingLoans) {
    const avail = secAmt[loan.debtor] || 0;
    const owed = loan.amount || 0;
    if (!(avail > 0) || !(owed > 0)) continue;
    const pay = r2(Math.min(avail, owed));
    if (!(pay > 0)) continue;
    secAmt[loan.debtor] = r2(secAmt[loan.debtor] - pay);
    secAmt[loan.creditor] = r2(secAmt[loan.creditor] + pay);
    repays.push({ debtor: loan.debtor, creditor: loan.creditor, amount: pay });
  }
  return repays;
}

function createdMs(mv) {
  // `clientCreatedAt` lo pone la app al crear (existe aunque el servidor no haya confirmado).
  if (typeof mv.clientCreatedAt === 'number') return mv.clientCreatedAt;
  const c = mv.createdAt;
  if (c && typeof c.toMillis === 'function') return c.toMillis();
  if (c && typeof c.seconds === 'number') return c.seconds * 1000;
  return 0; // movimientos viejos o importados sin fecha de creación: no cuentan
}

/** Cuenta lo fechado desde el inicio del reparto (26/11/2026), o fechado el 25/11 y creado después de empezar. */
export function inReparto(mv) {
  const d = mv.date || '';
  return d >= REPARTO.startDate || (d === '2026-11-25' && createdMs(mv) >= START_MS);
}

/**
 * Bs: el reparto se hace sobre lo que de verdad queda después de cambiar a
 * tasa Binance (USDT recibidos) más los Bs que se dejaron para gastos.
 */
export function bsConversion({ bs, bcv, binance, keepBs }) {
  const total = Number(bs) || 0;
  const keep = Math.min(Math.max(0, Number(keepBs) || 0), total);
  const convBs = total - keep;
  if (!(total > 0) || !(bcv > 0) || (convBs > 0 && !(binance > 0))) return null;
  const incomeUsd = total / bcv;
  const keepUsd = keep / bcv;
  const usdtNet = convBs > 0 ? convBs / binance : 0;
  const diff = convBs > 0 ? convBs / bcv - usdtNet : 0; // > 0: se pierde en el cambio
  return {
    bs: r2(total),
    bcv,
    binance: convBs > 0 ? binance : 0,
    keepBs: r2(keep),
    incomeUsd: r2(incomeUsd),
    keepUsd: r2(keepUsd),
    convBs: r2(convBs),
    usdtNet: r2(usdtNet),
    perdida: r2(Math.max(0, diff)),
    perdidaPct: convBs > 0 ? Math.max(0, diff) / (convBs / bcv) * 100 : 0,
  };
}

/** Monto sobre el que se reparte un ingreso. */
export function baseOf(mv) {
  if (mv.method === 'pago_movil' && mv.reparto && typeof mv.reparto.usdtNet === 'number') {
    return mv.reparto.usdtNet + (mv.reparto.keepUsd || 0);
  }
  return Number(mv.amount || 0);
}

/** Toma reembolsos de adelantos a terceros (La Bebada) usando la parte del propietario (`ownerShare`). */
function takeThirdPartyReimbursements(pendingAdv, ownerShare, world) {
  const reimb = [];
  if (!pendingAdv || !(ownerShare > 0)) return { reimb, total: 0 };
  let rem = r2(ownerShare);
  let total = 0;
  for (const sec of ['ops', 'mant', 'pre', 'sal']) {
    const owed = r2(pendingAdv[sec] || 0);
    if (!(owed > 0) || !(rem > 0)) continue;
    const pay = r2(Math.min(rem, owed));
    if (!(pay > 0)) continue;
    const acc = world === 'efectivo' ? 'efectivo' : WORLD_ACCOUNT[world === 'zelle' ? 'zelle' : 'binance'][sec];
    reimb.push({ sec, acc, amount: pay });
    rem = r2(rem - pay);
    total = r2(total + pay);
  }
  return { reimb, total };
}

export const BINANCE_MIN_CONVERT = 5;
export const BINANCE_BUY_FEE_PCT = 1.5;
const BINANCE_CONVERT_COINS = ['sol', 'eth', 'btc'];

/** Tasa efectiva de compra de USDT incluyendo el 1.5% de comisión. */
export function binanceBuyRate(baseRate) {
  const n = Number(baseRate || 0);
  if (!(n > 0)) return 0;
  return r2(n * (1 + BINANCE_BUY_FEE_PCT / 100));
}

/**
 * En Binance no se puede convertir menos de $5 USD por moneda (SOL, ETH, BTC).
 * Si una moneda queda < $5 (sumando lo que ya estaba esperando en USDT), se guarda
 * temporalmente en USDT y se convierte junta en el próximo cobro en Binance/Bs.
 */
function applyBinanceMinConvert(asign, pendingBinance) {
  const deferred = {};
  const released = {};
  let deferredTotal = 0;
  let releasedTotal = 0;

  for (const coin of BINANCE_CONVERT_COINS) {
    const newAmt = r2(asign[coin] || 0);
    const parked = r2(pendingBinance?.[coin] || 0);
    const combined = r2(newAmt + parked);
    if (!(combined > 0)) continue;

    if (combined < BINANCE_MIN_CONVERT) {
      if (newAmt > 0) {
        asign.usdt = r2((asign.usdt || 0) + newAmt);
        delete asign[coin];
        deferred[coin] = newAmt;
        deferredTotal = r2(deferredTotal + newAmt);
      }
    } else if (parked > 0) {
      asign[coin] = combined;
      asign.usdt = r2((asign.usdt || 0) - parked);
      released[coin] = parked;
      releasedTotal = r2(releasedTotal + parked);
    }
  }

  for (const k of Object.keys(asign)) {
    asign[k] = r2(asign[k]);
    if (!asign[k]) delete asign[k];
  }
  return {
    binanceDeferred: deferredTotal > 0 ? deferred : null,
    binanceDeferredTotal: deferredTotal,
    binanceReleased: releasedTotal > 0 ? released : null,
    binanceReleasedTotal: releasedTotal,
  };
}

/** Reparto de un ingreso. `salarioMes`: salario ya asignado ese mes. `pendingComp`: deuda de efectivo. `pendingLoans`: préstamos entre potes por reponer. */
export function allocate({
  method,
  base,
  keepUsd = 0,
  salarioMes = 0,
  pendingComp = null,
  pendingLoans = null,
  unit = null,
  pendingThirdPartyAdv = null,
  pendingBinance = null,
  date = null,
  noCommission = false,
  passThrough = false,
}) {
  const world = worldOf(method);
  const noMin = { binanceDeferred: null, binanceDeferredTotal: 0, binanceReleased: null, binanceReleasedTotal: 0 };
  if (!(base > 0)) {
    return { asign: {}, extra: 0, salEarned: 0, world, cashOwed: null, comp: null, compTotal: 0, loanRepays: [], thirdParty: null, passThrough: false, ...noMin };
  }

  // Cobros de paso directo (ej. lancha sustituta): 100% queda en la cuenta operativa del método
  // para pagar al dueño de la lancha sustituta, sin repartir a Préstamo/Mantenimiento/Salario.
  if (passThrough) {
    const opsAcc =
      world === 'bs'
        ? 'banesco'
        : world === 'efectivo'
          ? 'efectivo'
          : WORLD_ACCOUNT[world === 'zelle' ? 'zelle' : 'binance'].ops;
    return {
      asign: { [opsAcc]: r2(base) },
      extra: 0,
      salEarned: 0,
      world,
      cashOwed: null,
      comp: null,
      compTotal: 0,
      loanRepays: [],
      thirdParty: null,
      passThrough: true,
      ...noMin,
    };
  }

  // Unidades de terceros (ej. La Bebada): tu comisión (20%) va directo a Préstamo;
  // si adelantaste gastos de la lancha, se te reembolsan primero de la parte de Diego (80%).
  // En reembolsos/cruces del propietario (`noCommission`), el 100% va a la cuenta de Diego sin comisión.
  if (isThirdPartyUnit(unit)) {
    const commPct = noCommission ? 0 : (unitCommissionPct(unit) || 20);
    const commission = r2((base * commPct) / 100);
    const ownerShare = r2(base - commission);
    const { reimb, total: reimbTotal } = takeThirdPartyReimbursements(pendingThirdPartyAdv, ownerShare, world);
    const ownerNetForDiego = r2(ownerShare - reimbTotal);
    const thirdParty = { unit, commissionPct: commPct, commission, ownerShare, reimb, reimbTotal, ownerNetForDiego };

    if (world === 'efectivo') {
      const cashOwed = { pre: commission, mant: 0, sal: 0 };
      for (const r of reimb) {
        if (r.sec in cashOwed) cashOwed[r.sec] = r2(cashOwed[r.sec] + r.amount);
      }
      return {
        asign: { efectivo: r2(commission + reimbTotal) },
        extra: 0,
        salEarned: 0,
        world,
        cashOwed,
        comp: null,
        compTotal: 0,
        loanRepays: [],
        thirdParty,
        ...noMin,
      };
    }
    const accMap = WORLD_ACCOUNT[world === 'zelle' ? 'zelle' : 'binance'];
    const preAcc = accMap.pre;
    const reimbSec = { pre: 0, mant: 0, sal: 0, ops: 0 };
    for (const r of reimb) {
      if (r.sec in reimbSec) reimbSec[r.sec] = r2(reimbSec[r.sec] + r.amount);
    }

    // Si en Pago Móvil parte o todo se quedó/gastó en Bs (`keepUsd > 0`), ese monto permanece
    // en `banesco` (Operación) en vez de asignarse a Binance, y lo que correspondía a Préstamo/Mant/Salario
    // se compensa automáticamente en los próximos cobros digitales (igual que el efectivo).
    let remComm = commission;
    let keepToBanesco = 0;
    let cashOwed = null;
    if (world === 'bs' && keepUsd > 0) {
      const yoursTotal = r2(commission + reimbTotal);
      let remKeep = r2(Math.min(Math.max(0, keepUsd), yoursTotal));
      keepToBanesco = remKeep;
      const owed = { pre: 0, mant: 0, sal: 0 };
      for (const sec of ['ops', 'mant', 'sal', 'pre']) {
        if (!(remKeep > 0)) break;
        const take = r2(Math.min(remKeep, reimbSec[sec] || 0));
        if (take > 0) {
          reimbSec[sec] = r2(reimbSec[sec] - take);
          remKeep = r2(remKeep - take);
          if (sec in owed) owed[sec] = r2(owed[sec] + take);
        }
      }
      if (remKeep > 0 && remComm > 0) {
        const take = r2(Math.min(remKeep, remComm));
        remComm = r2(remComm - take);
        remKeep = r2(remKeep - take);
        owed.pre = r2(owed.pre + take);
      }
      if (owed.pre > 0 || owed.mant > 0 || owed.sal > 0) cashOwed = owed;
    }

    // Desde el 15/12/2026: si la sección reembolsada por Diego (ej. Mantenimiento) le debe
    // a otro pote (ej. Préstamo), ese reembolso repone automáticamente el préstamo interno.
    const loanRepays = !date || date >= '2026-12-15' ? applyLoanRepayments(reimbSec, pendingLoans) : [];
    const asign = {};
    if (keepToBanesco > 0) asign.banesco = keepToBanesco;
    if (remComm > 0) asign[preAcc] = remComm;
    for (const [sec, amt] of Object.entries(reimbSec)) {
      if (!(amt > 0)) continue;
      const targetAcc = accMap[sec];
      if (targetAcc) asign[targetAcc] = r2((asign[targetAcc] || 0) + amt);
    }
    const minRes = world === 'binance' || world === 'bs' ? applyBinanceMinConvert(asign, pendingBinance) : noMin;
    return {
      asign,
      extra: 0,
      salEarned: 0,
      world,
      cashOwed,
      comp: null,
      compTotal: 0,
      loanRepays,
      thirdParty,
      ...minRes,
    };
  }

  const pct = REPARTO.pct;
  if (world === 'efectivo') {
    const cashOwed = {
      pre: r2((base * pct.pre) / 100),
      mant: r2((base * pct.mant) / 100),
      sal: r2((base * pct.sal) / 100),
    };
    return { asign: { efectivo: r2(base) }, extra: 0, salEarned: 0, world, cashOwed, comp: null, compTotal: 0, loanRepays: [], thirdParty: null, ...noMin };
  }
  const keep = world === 'bs' ? Math.min(Math.max(0, keepUsd), base) : 0;
  const opsOfTotal = (base * pct.ops) / 100;

  const secAmt = { pre: 0, mant: 0, sal: 0, ops: 0 };

  // Si en Bs se usó o dejó en Banesco más que el 38% de operación, Banesco recibe
  // ese monto exacto y lo que realmente llega a Binance (`base - keep`) se reparte
  // completo con los porcentajes normales (23/22/17/38).
  if (world === 'bs' && keep > opsOfTotal) {
    const net = Math.max(0, base - keep);
    secAmt.pre = (net * pct.pre) / 100;
    secAmt.mant = (net * pct.mant) / 100;
    secAmt.sal = (net * pct.sal) / 100;
    secAmt.ops = (net * pct.ops) / 100;
  } else {
    secAmt.pre = (base * pct.pre) / 100;
    secAmt.mant = (base * pct.mant) / 100;
    secAmt.sal = (base * pct.sal) / 100;
    secAmt.ops = world === 'bs' ? opsOfTotal - keep : opsOfTotal;
  }

  // 1. Compensa efectivo que quedó en Tucacas tomando de la parte digital de Operación.
  const { comp, total: compTotal } = takeCompensation(pendingComp, secAmt.ops);
  if (compTotal > 0) {
    secAmt.pre += comp.pre;
    secAmt.mant += comp.mant;
    secAmt.sal += comp.sal;
    secAmt.ops = Math.max(0, secAmt.ops - compTotal);
  }

  // 2. Aplica techo mensual de salario ANTES de reponer préstamos internos,
  // para que lo que se usa en devolver préstamos de Salario también cuente contra el tope mensual.
  let extra = 0;
  if (salarioMes + secAmt.sal > REPARTO.salarioTecho) {
    extra = Math.min(secAmt.sal, salarioMes + secAmt.sal - REPARTO.salarioTecho);
    secAmt.sal -= extra;
    secAmt.pre += extra;
  }
  const salEarned = r2(secAmt.sal);

  // 3. Repone automáticamente préstamos internos entre potes (ej. Salario → Préstamo).
  const loanRepays = applyLoanRepayments(secAmt, pendingLoans);

  const acc = WORLD_ACCOUNT[world === 'zelle' ? 'zelle' : 'binance'];
  const asign = { [acc.pre]: secAmt.pre, [acc.mant]: secAmt.mant, [acc.sal]: secAmt.sal };
  if (world === 'bs') {
    if (keep > 0) asign.banesco = keep;
    asign.btc = secAmt.ops;
  } else {
    asign[acc.ops] = secAmt.ops;
  }
  for (const k of Object.keys(asign)) {
    asign[k] = r2(asign[k]);
    if (!asign[k]) delete asign[k];
  }
  const minRes = world === 'binance' || world === 'bs' ? applyBinanceMinConvert(asign, pendingBinance) : noMin;
  return {
    asign,
    extra: r2(extra),
    salEarned,
    world,
    cashOwed: null,
    comp: compTotal > 0 ? comp : null,
    compTotal,
    loanRepays,
    thirdParty: null,
    ...minRes,
  };
}

/** Sección (pre/mant/sal/ops) a la que corresponde un gasto por su categoría/descripción. */
function expenseSection(mv) {
  if (mv.category === 'Mantenimiento' || mv.category === 'Reparaciones' || mv.category === 'Limpieza') return 'mant';
  if (mv.category === 'Intereses' || mv.category === 'Pago de préstamo') return 'pre';
  if (/salario/i.test(mv.description || '')) return 'sal';
  return 'ops';
}

/** De qué cuenta sale un gasto, según método y categoría. */
export function expenseAccount(mv) {
  if (mv.category === 'Diferencia cambiaria') return null; // ya está descontado en el reparto
  if (mv.method === 'pago_movil') return 'banesco';
  if (mv.method === 'efectivo') return 'efectivo';
  return WORLD_ACCOUNT[mv.method === 'binance' ? 'binance' : 'zelle'][expenseSection(mv)];
}

/** Saldos por cuenta, detalle de cada ingreso repartido, efectivo por compensar y préstamos internos por reponer. */
export function computeReparto(movements, repartoMovs) {
  const balances = Object.fromEntries(REPARTO_ACCOUNTS.map((a) => [a.id, 0]));
  const salByMonth = {};
  const salSpentByMonth = {};
  const incomes = [];
  const expenses = [];
  const pendingComp = { pre: 0, mant: 0, sal: 0 };
  const pendingLoans = [];
  const pendingThirdPartyAdv = { ops: 0, mant: 0, pre: 0, sal: 0 };
  const pendingBinance = { sol: 0, eth: 0, btc: 0 };
  let thirdPartyDue = 0;

  const events = [
    ...movements.filter(inReparto).map((mv) => ({ kind: 'mv', date: mv.date || '', ms: createdMs(mv), mv })),
    ...repartoMovs.map((t) => ({ kind: 'tr', date: t.fecha || '', ms: createdMs(t), t })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.ms - b.ms);

  for (const ev of events) {
    if (ev.kind === 'tr') {
      const t = ev.t;
      const amt = Number(t.monto || 0);
      if (t.de in balances) balances[t.de] -= amt;
      if (t.a in balances) balances[t.a] += amt;
      const fromSec = ACC_SEC[t.de];
      const toSec = ACC_SEC[t.a];
      const trMonth = (t.fecha || '').slice(0, 7);
      if (trMonth && amt > 0) {
        if (fromSec === 'sal' && !toSec) {
          salSpentByMonth[trMonth] = r2((salSpentByMonth[trMonth] || 0) + amt);
        } else if (!fromSec && toSec === 'sal') {
          salSpentByMonth[trMonth] = r2((salSpentByMonth[trMonth] || 0) - amt);
        }
      }
      if (t.reponer && fromSec && toSec && fromSec !== toSec && amt > 0) {
        // Préstamo interno: `toSec` tomó plata de `fromSec`, así que `toSec` le debe a `fromSec`.
        addInternalDebt(pendingLoans, toSec, fromSec, amt);
      } else {
        if (t.de === 'efectivo' && toSec && toSec in pendingComp) {
          pendingComp[toSec] = r2(Math.max(0, pendingComp[toSec] - amt));
        }
        if (fromSec && toSec && fromSec !== toSec) {
          // Si devuelves manualmente desde el pote deudor al acreedor, descuenta la deuda.
          reduceInternalDebt(pendingLoans, fromSec, toSec, amt);
        }
      }
      if (t.de === 'usdt' && t.a in pendingBinance && !t.reponer) {
        pendingBinance[t.a] = r2(Math.max(0, pendingBinance[t.a] - amt));
      }
      continue;
    }

    const mv = ev.mv;
    if (mv.type === 'income') {
      const month = (mv.date || '').slice(0, 7);
      const salarioMes = salByMonth[month] || 0;
      const compAntes = { ...pendingComp };
      const loansAntes = pendingLoans.map((l) => ({ ...l }));
      const thirdPartyAdvAntes = { ...pendingThirdPartyAdv };
      const binanceAntes = { ...pendingBinance };
      const res = allocate({
        method: mv.method,
        base: baseOf(mv),
        keepUsd: mv.reparto?.keepUsd || 0,
        salarioMes,
        pendingComp: compAntes,
        pendingLoans: loansAntes,
        unit: mv.unit,
        pendingThirdPartyAdv: thirdPartyAdvAntes,
        pendingBinance: binanceAntes,
        date: mv.date,
        noCommission: isThirdPartyReimbursement(mv),
        passThrough: isPassThroughIncome(mv),
      });

      if (res.thirdParty) {
        thirdPartyDue = r2(thirdPartyDue + res.thirdParty.ownerShare);
      }

      // Un Pago Móvil sin marcar "Ya lo repartí" sigue en Bolívares (Bs) hasta cambiarlo a Binance.
      const pendingBs = mv.method === 'pago_movil' && !mv.repartido;
      if (pendingBs) {
        balances.banesco += res.thirdParty ? r2(res.thirdParty.commission + res.thirdParty.reimbTotal) : Number(mv.amount || 0);
      } else {
        if (res.binanceDeferred) {
          for (const [coin, amt] of Object.entries(res.binanceDeferred)) {
            pendingBinance[coin] = r2((pendingBinance[coin] || 0) + amt);
          }
        }
        if (res.binanceReleased) {
          for (const [coin, amt] of Object.entries(res.binanceReleased)) {
            pendingBinance[coin] = r2(Math.max(0, (pendingBinance[coin] || 0) - amt));
          }
        }
        if (res.thirdParty && res.thirdParty.reimb.length > 0) {
          for (const r of res.thirdParty.reimb) {
            pendingThirdPartyAdv[r.sec] = r2(Math.max(0, pendingThirdPartyAdv[r.sec] - r.amount));
          }
        }
        if (res.cashOwed) {
          pendingComp.pre = r2(pendingComp.pre + res.cashOwed.pre);
          pendingComp.mant = r2(pendingComp.mant + res.cashOwed.mant);
          pendingComp.sal = r2(pendingComp.sal + res.cashOwed.sal);
        } else if (res.comp) {
          pendingComp.pre = r2(Math.max(0, pendingComp.pre - res.comp.pre));
          pendingComp.mant = r2(Math.max(0, pendingComp.mant - res.comp.mant));
          pendingComp.sal = r2(Math.max(0, pendingComp.sal - res.comp.sal));
        }
        if (res.loanRepays && res.loanRepays.length > 0) {
          for (const rep of res.loanRepays) {
            reduceInternalDebt(pendingLoans, rep.debtor, rep.creditor, rep.amount);
          }
        }
        salByMonth[month] = r2(salarioMes + (res.salEarned || 0));
        for (const [k, v] of Object.entries(res.asign)) balances[k] += v;
      }
      incomes.push({ mv, ...res, salarioMesAntes: salarioMes, compAntes, loansAntes, thirdPartyAdvAntes, binanceAntes, pendingBs });
    } else if (mv.type === 'expense') {
      const amt = Number(mv.amount || 0);
      if (isThirdPartyUnit(mv.unit)) {
        // Primero sale de lo acumulado de Diego; si Diego no tiene saldo suficiente,
        // el adelanto sale de tu cuenta real y queda anotado para reembolsarse solo.
        const fromDiego = r2(Math.min(Math.max(0, thirdPartyDue), amt));
        const advance = r2(amt - fromDiego);
        thirdPartyDue = r2(thirdPartyDue - amt);
        if (advance > 0) {
          const acc = expenseAccount(mv);
          if (acc) {
            const sec = expenseSection(mv);
            if (acc === 'banesco') {
              const fromBs = r2(Math.min(Math.max(0, balances.banesco), advance));
              const fromBinance = r2(advance - fromBs);
              const binanceAcc = WORLD_ACCOUNT.binance[sec];
              if (fromBs > 0) balances.banesco -= fromBs;
              if (fromBinance > 0) balances[binanceAcc] -= fromBinance;
              expenses.push({ mv, acc: fromBs >= advance ? 'banesco' : binanceAcc });
            } else {
              balances[acc] -= advance;
              expenses.push({ mv, acc });
            }
            pendingThirdPartyAdv[sec] = r2((pendingThirdPartyAdv[sec] || 0) + advance);
          }
        }
        continue;
      }
      const acc = expenseAccount(mv);
      if (!acc) continue;
      const expMonth = (mv.date || '').slice(0, 7);
      if (acc === 'banesco') {
        // Si hay saldo en Bs se usa primero; el resto sale de Binance según la categoría (nunca deja Bs en negativo).
        const fromBs = r2(Math.min(Math.max(0, balances.banesco), amt));
        const fromBinance = r2(amt - fromBs);
        const binanceAcc = WORLD_ACCOUNT.binance[expenseSection(mv)];
        if (fromBs > 0) balances.banesco -= fromBs;
        if (fromBinance > 0) balances[binanceAcc] -= fromBinance;
        if (expMonth && fromBinance > 0 && expenseSection(mv) === 'sal') {
          salSpentByMonth[expMonth] = r2((salSpentByMonth[expMonth] || 0) + fromBinance);
        }
        expenses.push({ mv, acc: fromBs >= amt ? 'banesco' : fromBs > 0 ? 'banesco' : binanceAcc });
      } else {
        balances[acc] -= amt;
        if (expMonth && ACC_SEC[acc] === 'sal') {
          salSpentByMonth[expMonth] = r2((salSpentByMonth[expMonth] || 0) + amt);
        }
        expenses.push({ mv, acc });
      }
    }
  }
  for (const k of Object.keys(balances)) balances[k] = r2(balances[k]);
  const pendingCompTotal = r2(pendingComp.pre + pendingComp.mant + pendingComp.sal);
  const pendingLoansTotal = r2(pendingLoans.reduce((s, l) => s + l.amount, 0));
  const pendingThirdPartyAdvTotal = r2(
    pendingThirdPartyAdv.ops + pendingThirdPartyAdv.mant + pendingThirdPartyAdv.pre + pendingThirdPartyAdv.sal
  );
  const pendingBinanceTotal = r2(pendingBinance.sol + pendingBinance.eth + pendingBinance.btc);
  return {
    balances,
    incomes,
    expenses,
    salByMonth,
    salSpentByMonth,
    pendingComp,
    pendingCompTotal,
    pendingLoans,
    pendingLoansTotal,
    pendingThirdPartyAdv,
    pendingThirdPartyAdvTotal,
    thirdPartyDue,
    pendingBinance,
    pendingBinanceTotal,
  };
}

export function sectionTotal(balances, sec) {
  return r2(REPARTO_ACCOUNTS.filter((a) => a.sec === sec).reduce((s, a) => s + balances[a.id], 0));
}

const WEEKLY_OPS_CATEGORIES = ['Marina/Muelle', 'Gasolina'];

/** Promedio semanal de gastos operativos fijos (marinos, muelle, gasolina) en las últimas 4 semanas. */
export function weeklyOpsNeed(movements, todayStr) {
  const from = format(subDays(parseISO(todayStr), 28), 'yyyy-MM-dd');
  const total = movements
    .filter(
      (m) =>
        m.type === 'expense' &&
        !isThirdPartyUnit(m.unit) &&
        m.date >= from &&
        m.date <= todayStr &&
        (WEEKLY_OPS_CATEGORIES.includes(m.category) ||
          (m.category === 'Personal' && !/salario|gastos personales/i.test(m.description || '')))
    )
    .reduce((s, m) => s + Number(m.amount || 0), 0);
  return r2(total / 4);
}

const PRIORITY_RANK = { alta: 0, media: 1, baja: 2 };

/**
 * Prioridad de uso del Efectivo Tucacas:
 * 1 = Marinos y toques de muelle
 * 2 = Mensualidad de la marina y mensualidad de Richard (si sobra efectivo)
 * 0 = No prioritario para efectivo de Tucacas
 */
function tucacasCashTier(p) {
  const title = String(p.title || '');
  const txt = `${title} ${p.note || ''}`;
  if (
    p.salidaKind === 'marino' ||
    p.salidaKind === 'muelle' ||
    (!/aguinaldo/i.test(title) && /marinos?\b|toques?\s+de\s+muelle/i.test(title))
  ) {
    return 1;
  }
  if (p.category === 'Marina/Muelle' || (/richard/i.test(txt) && /mensualidad/i.test(txt)) || /aguinaldo/i.test(title)) {
    return 2;
  }
  return 0;
}

/** Identifica gastos operativos semanales de salidas (marinos, toques de muelle, gasolina). */
function isWeeklySalidaExpense(p) {
  if (p.salidaKind === 'marino' || p.salidaKind === 'muelle' || p.salidaKind === 'gasolina') return true;
  const title = String(p.title || '');
  return (
    !/aguinaldo/i.test(title) &&
    /marinos?\s+pendientes|toques?\s+de\s+muelle|gasolina\s+por\s+reponer/i.test(title)
  );
}

/**
 * Evalúa qué pagos programados ya se pueden pagar hoy sin afectar el colchón semanal
 * de Operación ni tocar Préstamo (salvo pagos propios del préstamo).
 * Prioriza el Efectivo Tucacas primero para marinos y toques de muelle, y si sobra,
 * para mensualidad de la marina y mensualidad de Richard.
 * Los gastos operativos semanales de salidas (marinos, toques, gasolina) sí pueden usar
 * la liquidez real de Operación (BTC + Bs + Chase Ops positivo), pues para ellos existe el colchón.
 */
export function evaluateScheduledPayments(scheduledPayments, balances, weeklyNeed) {
  const opsTotal = sectionTotal(balances, 'ops');
  const mantTotal = sectionTotal(balances, 'mant');
  const preTotal = sectionTotal(balances, 'pre');
  const salTotal = sectionTotal(balances, 'sal');
  const tucacasCashTotal = r2(Math.max(0, Number(balances.efectivo || 0)));
  const opsLiquidNonCash = r2(
    Math.max(0, Number(balances.btc || 0)) +
      Math.max(0, Number(balances.banesco || 0)) +
      Math.max(0, Number(balances.chase_ops || 0))
  );

  const potFree = {
    ops: r2(Math.max(0, opsTotal - weeklyNeed)),
    mant: r2(Math.max(0, mantTotal)),
    pre: r2(Math.max(0, preTotal)),
    sal: r2(Math.max(0, salTotal)),
  };

  const pending = (scheduledPayments || [])
    .filter((p) => p.status !== 'paid')
    .map((p) => {
      const totalAmount = r2(Number(p.totalAmount || 0));
      const paidAmount = r2(Number(p.paidAmount || 0));
      const remaining = r2(Math.max(0, totalAmount - paidAmount));
      const sec = expenseSection({ category: p.category, description: p.title });
      const cashTier = tucacasCashTier(p);
      const weeklySalida = isWeeklySalidaExpense(p);
      return { ...p, totalAmount, paidAmount, remaining, sec, cashTier, weeklySalida };
    })
    .filter((p) => p.remaining > 0)
    .sort((a, b) => {
      // 1) Marinos y toques de muelle (Tier 1), 2) Gasolina por reponer (semanal de salidas), 3) resto por prioridad/fecha
      if (a.cashTier === 1 && b.cashTier !== 1) return -1;
      if (b.cashTier === 1 && a.cashTier !== 1) return 1;
      if (a.weeklySalida && !b.weeklySalida) return -1;
      if (!a.weeklySalida && b.weeklySalida) return 1;
      const pa = PRIORITY_RANK[a.priority] ?? 1;
      const pb = PRIORITY_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      if (a.dueDate && !b.dueDate) return -1;
      if (!a.dueDate && b.dueDate) return 1;
      return a.remaining - b.remaining;
    });

  // Paso 1: asignar Efectivo Tucacas por prioridad (Tier 1 -> Tier 2)
  let remCash = tucacasCashTotal;
  const cashAlloc = new Map();
  for (const tier of [1, 2]) {
    for (const p of pending) {
      if (p.cashTier !== tier || !(remCash > 0)) continue;
      const use = r2(Math.min(remCash, p.remaining));
      if (use > 0) {
        cashAlloc.set(p.id, use);
        remCash = r2(remCash - use);
      }
    }
  }
  const cashUsed = r2(tucacasCashTotal - remCash);
  let remOpsLiquid = opsLiquidNonCash;
  const runningBudget = {
    ...potFree,
    // El efectivo ya reservado a pagos locales no se vuelve a contar en ops libre
    ops: r2(Math.max(0, opsTotal - cashUsed - weeklyNeed)),
  };

  // Saldos reales disponibles por cuenta para recomendar exactamente de dónde sacar cada pago.
  const SOURCE_ORDER = {
    ops: ['banesco', 'btc', 'chase_ops'],
    mant: ['sol', 'chase_mant'],
    sal: ['eth', 'bofa4962'],
    pre: ['usdt', 'bofa6614'],
  };
  const SOURCE_LABELS = {
    efectivo: 'Efectivo Tucacas',
    banesco: 'Bolívares (Bs)',
    btc: 'Binance BTC',
    chase_ops: 'Chase Ops',
    sol: 'Binance SOL',
    chase_mant: 'Chase Mant.',
    eth: 'Binance ETH',
    bofa4962: 'BofA 4962',
    usdt: 'Binance USDT',
    bofa6614: 'BofA 6614',
  };
  const remAcc = {};
  for (const list of Object.values(SOURCE_ORDER)) {
    for (const acc of list) remAcc[acc] = r2(Math.max(0, Number(balances[acc] || 0)));
  }

  let readyCount = 0;
  let readyTotal = 0;
  let totalPending = 0;

  const items = pending.map((p) => {
    totalPending = r2(totalPending + p.remaining);
    const cashPart = cashAlloc.get(p.id) || 0;
    const afterCash = r2(p.remaining - cashPart);
    let potPart = 0;
    if (afterCash > 0) {
      if (p.sec === 'ops' && p.weeklySalida) {
        potPart = r2(Math.min(remOpsLiquid, afterCash));
        if (potPart > 0) {
          remOpsLiquid = r2(remOpsLiquid - potPart);
          runningBudget.ops = r2(Math.max(0, runningBudget.ops - potPart));
        }
      } else {
        const availPot = runningBudget[p.sec] || 0;
        potPart = r2(Math.min(availPot, afterCash));
        if (potPart > 0) {
          runningBudget[p.sec] = r2(availPot - potPart);
          if (p.sec === 'ops') remOpsLiquid = r2(Math.max(0, remOpsLiquid - potPart));
        }
      }
    }

    const paySources = [];
    if (cashPart > 0) {
      paySources.push({ acc: 'efectivo', label: SOURCE_LABELS.efectivo, amount: cashPart });
    }
    let remNeed = potPart;
    for (const acc of SOURCE_ORDER[p.sec] || []) {
      if (!(remNeed > 0)) break;
      const avail = remAcc[acc] || 0;
      const take = r2(Math.min(avail, remNeed));
      if (take > 0) {
        paySources.push({ acc, label: SOURCE_LABELS[acc] || acc, amount: take });
        remAcc[acc] = r2(avail - take);
        remNeed = r2(remNeed - take);
      }
    }

    const canPayNow = r2(cashPart + potPart);
    const missing = r2(Math.max(0, p.remaining - canPayNow));
    let readiness = 'wait';
    if (missing <= 0.005) {
      readiness = 'ready';
      readyCount++;
      readyTotal = r2(readyTotal + p.remaining);
    } else if (canPayNow > 0) {
      readiness = 'partial';
    }

    const payWithTucacas = cashPart > 0 && potPart <= 0;
    return { ...p, readiness, canPayNow, missing, cashPart, payWithTucacas, paySources };
  });

  const paid = (scheduledPayments || []).filter(
    (p) => p.status === 'paid' || Number(p.paidAmount || 0) >= Number(p.totalAmount || 0)
  );

  return { items, paid, readyCount, readyTotal, totalPending, potFree, tucacasCashTotal, weeklyNeed };
}

export function nextInterest(todayStr) {
  let d = parseISO(REPARTO.primerInteres);
  const t = parseISO(todayStr);
  while (d < t) d = addDays(d, REPARTO.interesCadaDias);
  return { date: format(d, 'yyyy-MM-dd'), days: differenceInCalendarDays(d, t) };
}

/** Tasa paralelo en vivo (aprox. Binance), solo como sugerencia. */
export async function fetchParaleloRate() {
  const res = await fetch('https://ve.dolarapi.com/v1/dolares/paralelo', { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const rate = Number(data.promedio ?? data.venta ?? data.compra);
  if (!(rate > 0)) throw new Error('Sin tasa');
  return { rate, date: data.fechaActualizacion || null };
}

/**
 * Divide una conversión única de Bs → USDT entre varios cobros agrupados (propios + La Bebada).
 * Prioriza absorber `keepBs` (Bs usados o dejados en cuenta) con los cobros propios primero,
 * para no tocar los Bs de terceros (Diego) salvo que exceda los cobros propios.
 * Calcula `ownPerdida` solo sobre la porción convertida de unidades propias.
 */
export function splitGroupBsConversion(ordered, conv) {
  if (!conv || !Array.isArray(ordered) || ordered.length === 0) return null;
  const n = ordered.length;
  const rawBs = ordered.map((i) => i.mv.reparto?.bs || r2(Number(i.mv.amount || 0) * conv.bcv));
  const rawSum = r2(rawBs.reduce((s, v) => s + v, 0));
  const bsParts = rawBs.slice();
  if (n > 0 && Math.abs(conv.bs - rawSum) > 0.001) {
    bsParts[n - 1] = r2(Math.max(0, bsParts[n - 1] + (conv.bs - rawSum)));
  }

  const ownIdxs = [];
  const tpIdxs = [];
  for (let i = 0; i < n; i++) {
    if (isThirdPartyUnit(ordered[i].mv.unit)) tpIdxs.push(i);
    else ownIdxs.push(i);
  }

  const ownBsTotal = r2(ownIdxs.reduce((s, idx) => s + bsParts[idx], 0));
  const tpBsTotal = r2(tpIdxs.reduce((s, idx) => s + bsParts[idx], 0));
  const ownKeepBsTotal = r2(Math.min(conv.keepBs, ownBsTotal));
  const tpKeepBsTotal = r2(Math.min(Math.max(0, r2(conv.keepBs - ownKeepBsTotal)), tpBsTotal));

  const keepBsParts = new Array(n).fill(0);
  function prorate(idxs, totalToAssign, totalWeight) {
    if (idxs.length === 0 || !(totalToAssign > 0) || !(totalWeight > 0)) return;
    let rem = totalToAssign;
    for (let k = 0; k < idxs.length; k++) {
      const idx = idxs[k];
      const part =
        k === idxs.length - 1
          ? r2(Math.min(bsParts[idx], rem))
          : r2(Math.min(bsParts[idx], (totalToAssign * bsParts[idx]) / totalWeight));
      keepBsParts[idx] = part;
      rem = r2(rem - part);
    }
  }
  prorate(ownIdxs, ownKeepBsTotal, ownBsTotal);
  prorate(tpIdxs, tpKeepBsTotal, tpBsTotal);

  const convBsParts = bsParts.map((b, idx) => r2(Math.max(0, b - keepBsParts[idx])));
  const keepUsdParts = keepBsParts.map((kb) => (conv.bcv > 0 ? r2(kb / conv.bcv) : 0));
  const usdtParts = convBsParts.map((cb) => (conv.binance > 0 ? r2(cb / conv.binance) : 0));

  // Ajusta centavos residuales para cuadrar exacto con conv.keepUsd y conv.usdtNet.
  const keepUsdSum = r2(keepUsdParts.reduce((s, v) => s + v, 0));
  const lastKeepIdx = [...ownIdxs, ...tpIdxs].reverse().find((idx) => keepBsParts[idx] > 0);
  if (lastKeepIdx !== undefined && Math.abs(conv.keepUsd - keepUsdSum) > 0.001) {
    keepUsdParts[lastKeepIdx] = r2(Math.max(0, keepUsdParts[lastKeepIdx] + (conv.keepUsd - keepUsdSum)));
  }

  const usdtSum = r2(usdtParts.reduce((s, v) => s + v, 0));
  const lastConvIdx = [...ownIdxs, ...tpIdxs].reverse().find((idx) => convBsParts[idx] > 0);
  if (lastConvIdx !== undefined && Math.abs(conv.usdtNet - usdtSum) > 0.001) {
    usdtParts[lastConvIdx] = r2(Math.max(0, usdtParts[lastConvIdx] + (conv.usdtNet - usdtSum)));
  }

  const parts = ordered.map((item, idx) => ({
    id: item.mv.id,
    isThirdParty: isThirdPartyUnit(item.mv.unit),
    bs: bsParts[idx],
    bcv: conv.bcv,
    binance: conv.binance,
    keepBs: keepBsParts[idx],
    keepUsd: keepUsdParts[idx],
    convBs: convBsParts[idx],
    usdtNet: usdtParts[idx],
  }));

  const ownConvBs = r2(ownIdxs.reduce((s, idx) => s + convBsParts[idx], 0));
  const ownUsdtNet = r2(ownIdxs.reduce((s, idx) => s + usdtParts[idx], 0));
  const ownPerdida = ownConvBs > 0 && conv.bcv > 0 ? r2(Math.max(0, ownConvBs / conv.bcv - ownUsdtNet)) : 0;
  const tpConvBs = r2(tpIdxs.reduce((s, idx) => s + convBsParts[idx], 0));
  const tpUsdtNet = r2(tpIdxs.reduce((s, idx) => s + usdtParts[idx], 0));

  return {
    parts,
    ownCount: ownIdxs.length,
    tpCount: tpIdxs.length,
    ownBsTotal,
    ownKeepBsTotal,
    ownConvBs,
    ownUsdtNet,
    ownPerdida,
    tpBsTotal,
    tpKeepBsTotal,
    tpConvBs,
    tpUsdtNet,
  };
}

/**
 * Simula el reparto conjunto de varios cobros pendientes (propios y/o La Bebada)
 * usando `computeReparto` real para reflejar con exactitud préstamos internos,
 * reembolsos de terceros y mínimo de $5 en Binance.
 */
export function simulateGroupReparto(ordered, movements, repartoMovs, conv) {
  if (!Array.isArray(ordered) || ordered.length === 0) return null;
  const split = conv ? splitGroupBsConversion(ordered, conv) : null;
  const partById = new Map((split?.parts || []).map((p) => [p.id, p]));
  const orderedIds = new Set(ordered.map((i) => i.mv.id));

  const simMovements = movements.map((m) => {
    if (!orderedIds.has(m.id)) return m;
    const p = partById.get(m.id);
    if (p) {
      return {
        ...m,
        repartido: true,
        reparto: {
          bs: p.bs,
          bcv: p.bcv,
          binance: p.binance,
          keepBs: p.keepBs,
          keepUsd: p.keepUsd,
          usdtNet: p.usdtNet,
        },
      };
    }
    return { ...m, repartido: true };
  });

  const sim = computeReparto(simMovements, repartoMovs);
  const simItems = ordered.map((i) => sim.incomes.find((inc) => inc.mv.id === i.mv.id)).filter(Boolean);

  const asign = {};
  const loanMap = new Map();
  const reimbMap = new Map();
  const netBinCoin = { sol: 0, eth: 0, btc: 0 };
  let extra = 0;
  let compTotal = 0;
  let tpCount = 0;
  let tpCommission = 0;
  let tpOwnerShare = 0;
  let tpReimbTotal = 0;
  let tpOwnerNetForDiego = 0;
  let tpCommissionPct = 20;

  for (const inc of simItems) {
    for (const [acc, val] of Object.entries(inc.asign || {})) {
      asign[acc] = r2((asign[acc] || 0) + val);
    }
    extra = r2(extra + (inc.extra || 0));
    compTotal = r2(compTotal + (inc.compTotal || 0));
    for (const rep of inc.loanRepays || []) {
      const key = `${rep.debtor}->${rep.creditor}`;
      const cur = loanMap.get(key) || { debtor: rep.debtor, creditor: rep.creditor, amount: 0 };
      cur.amount = r2(cur.amount + rep.amount);
      loanMap.set(key, cur);
    }
    if (inc.binanceDeferred) {
      for (const [c, v] of Object.entries(inc.binanceDeferred)) netBinCoin[c] = r2((netBinCoin[c] || 0) + v);
    }
    if (inc.binanceReleased) {
      for (const [c, v] of Object.entries(inc.binanceReleased)) netBinCoin[c] = r2((netBinCoin[c] || 0) - v);
    }
    if (inc.thirdParty) {
      tpCount++;
      tpCommissionPct = inc.thirdParty.commissionPct;
      tpCommission = r2(tpCommission + inc.thirdParty.commission);
      tpOwnerShare = r2(tpOwnerShare + inc.thirdParty.ownerShare);
      tpReimbTotal = r2(tpReimbTotal + inc.thirdParty.reimbTotal);
      tpOwnerNetForDiego = r2(tpOwnerNetForDiego + inc.thirdParty.ownerNetForDiego);
      for (const r of inc.thirdParty.reimb || []) {
        const key = `${r.sec}:${r.acc}`;
        const cur = reimbMap.get(key) || { sec: r.sec, acc: r.acc, amount: 0 };
        cur.amount = r2(cur.amount + r.amount);
        reimbMap.set(key, cur);
      }
    }
  }

  for (const k of Object.keys(asign)) {
    if (!asign[k]) delete asign[k];
  }

  const binanceDeferred = {};
  const binanceReleased = {};
  for (const [c, v] of Object.entries(netBinCoin)) {
    if (v > 0.005) binanceDeferred[c] = r2(v);
    else if (v < -0.005) binanceReleased[c] = r2(Math.abs(v));
  }

  const thirdPartySummary =
    tpCount > 0
      ? {
          count: tpCount,
          commissionPct: tpCommissionPct,
          commission: tpCommission,
          ownerShare: tpOwnerShare,
          reimb: [...reimbMap.values()],
          reimbTotal: tpReimbTotal,
          ownerNetForDiego: tpOwnerNetForDiego,
          usdtNet: split ? split.tpUsdtNet : r2(tpCommission + tpOwnerShare),
          bsTotal: split ? split.tpBsTotal : 0,
          convBs: split ? split.tpConvBs : 0,
        }
      : null;

  return {
    asign,
    extra,
    compTotal,
    loanRepays: [...loanMap.values()],
    binanceDeferred: Object.keys(binanceDeferred).length > 0 ? binanceDeferred : null,
    binanceReleased: Object.keys(binanceReleased).length > 0 ? binanceReleased : null,
    thirdPartySummary,
    split,
    hasOwn: ordered.some((i) => !isThirdPartyUnit(i.mv.unit)),
    hasThirdParty: tpCount > 0,
  };
}

export const CASH_CUSTODIANS = [
  { id: 'rafael', accId: 'cash_rafael', label: 'Sr. Rafael', role: 'Apartamento 5H' },
  { id: 'richard', accId: 'cash_richard', label: 'Richard', role: 'Lanchas' },
  { id: 'thomas', accId: 'cash_thomas', label: 'Thomas', role: 'En mano' },
];

const CASH_ACC_TO_ID = Object.fromEntries(CASH_CUSTODIANS.map((c) => [c.accId, c.id]));
export const CASH_ACC_LABELS = Object.fromEntries(CASH_CUSTODIANS.map((c) => [c.accId, `Efectivo · ${c.label}`]));

/** Custodio por defecto de un movimiento en efectivo: Apto 5H → Sr. Rafael, Lanchas → Richard. */
export function defaultCashCustodian(mv) {
  if (mv?.cashHolder && CASH_CUSTODIANS.some((c) => c.id === mv.cashHolder)) return mv.cashHolder;
  return mv?.unit === 'apto5h' ? 'rafael' : 'richard';
}

/**
 * Desglosa el saldo total de Efectivo (desde REPARTO.start) por quién tiene físicamente el dinero:
 * Sr. Rafael (Apartamento 5H), Richard (Lanchas) y Thomas (En mano), incluyendo entregas entre ellos.
 */
export function computeCashCustodians(movements, repartoMovs = []) {
  const balances = { rafael: 0, richard: 0, thomas: 0 };
  const entries = { rafael: [], richard: [], thomas: [] };

  const events = [
    ...movements
      .filter((mv) => inReparto(mv) && mv.method === 'efectivo')
      .map((mv) => ({ kind: 'mv', date: mv.date || '', ms: createdMs(mv), mv })),
    ...repartoMovs
      .filter(
        (t) =>
          (t.fecha || '') >= REPARTO.start &&
          (t.de === 'efectivo' || t.a === 'efectivo' || t.de in CASH_ACC_TO_ID || t.a in CASH_ACC_TO_ID)
      )
      .map((t) => ({ kind: 'tr', date: t.fecha || '', ms: createdMs(t), t })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.ms - b.ms);

  for (const ev of events) {
    if (ev.kind === 'mv') {
      const mv = ev.mv;
      const amt = Number(mv.amount || 0);
      if (!(amt > 0)) continue;
      const holder = defaultCashCustodian(mv);
      const signed = mv.type === 'income' ? amt : -amt;
      balances[holder] = r2(balances[holder] + signed);
      entries[holder].push({
        id: mv.id,
        date: mv.date,
        amount: signed,
        label: mv.description || (mv.type === 'income' ? 'Cobro en efectivo' : 'Gasto en efectivo'),
        kind: mv.type,
      });
    } else {
      const t = ev.t;
      const amt = Number(t.monto || 0);
      if (!(amt > 0)) continue;
      const fromHolder =
        CASH_ACC_TO_ID[t.de] || (t.de === 'efectivo' ? (t.cashHolder in balances ? t.cashHolder : 'richard') : null);
      const toHolder =
        CASH_ACC_TO_ID[t.a] || (t.a === 'efectivo' ? (t.cashHolder in balances ? t.cashHolder : 'thomas') : null);

      if (fromHolder) {
        balances[fromHolder] = r2(balances[fromHolder] - amt);
        const toName = toHolder ? CASH_CUSTODIANS.find((c) => c.id === toHolder)?.label : t.a;
        entries[fromHolder].push({
          id: t.id + '_out',
          date: t.fecha,
          amount: -amt,
          label: t.nota || `Entrega a ${toName}`,
          kind: 'transfer',
          trId: t.id,
        });
      }
      if (toHolder) {
        balances[toHolder] = r2(balances[toHolder] + amt);
        const fromName = fromHolder ? CASH_CUSTODIANS.find((c) => c.id === fromHolder)?.label : t.de;
        entries[toHolder].push({
          id: t.id + '_in',
          date: t.fecha,
          amount: amt,
          label: t.nota || `Recibido de ${fromName}`,
          kind: 'transfer',
          trId: t.id,
        });
      }
    }
  }

  for (const c of CASH_CUSTODIANS) {
    entries[c.id].reverse();
  }

  const total = r2(balances.rafael + balances.richard + balances.thomas);
  return { balances, total, entries };
}


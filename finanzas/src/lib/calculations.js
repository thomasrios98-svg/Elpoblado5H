import {
  UNITS,
  PAYMENT_METHODS,
  LIQUIDACION_CATEGORY,
  activeUnits,
  isThirdPartyUnit,
  isThirdPartyReimbursement,
  unitCommissionPct,
} from './constants.js';

const r2 = (v) => Math.round(v * 100) / 100;

/** Monto neto real en USD/USDT tras conversión de Pago Móvil (Bs → Binance) si ya se repartió. */
export function effectiveThirdPartyAmount(mv) {
  const amt = Number(mv?.amount || 0);
  if (mv?.method === 'pago_movil' && mv.reparto && typeof mv.reparto.usdtNet === 'number') {
    return r2(mv.reparto.usdtNet + (mv.reparto.keepUsd || 0));
  }
  return r2(amt);
}

/** Ingreso real para El Poblado 5H (en unidades de terceros solo cuenta la comisión sobre el monto neto real). */
export function businessIncomeOf(mv) {
  if (mv.type !== 'income') return 0;
  const amt = Number(mv.amount || 0);
  if (isThirdPartyUnit(mv.unit)) {
    if (isThirdPartyReimbursement(mv)) return 0;
    const eff = effectiveThirdPartyAmount(mv);
    return r2((eff * unitCommissionPct(mv.unit)) / 100);
  }
  return amt;
}

/** Gasto real para El Poblado 5H (en unidades de terceros el propietario asume el 100%). */
export function businessExpenseOf(mv) {
  if (mv.type !== 'expense') return 0;
  if (isThirdPartyUnit(mv.unit)) return 0;
  return Number(mv.amount || 0);
}

export function inPeriod(dateStr, { year, month }) {
  if (!dateStr) return false;
  const [y, m] = dateStr.split('-').map(Number);
  if (year && y !== year) return false;
  if (month && m !== month) return false;
  return true;
}

export function filterMovements(movements, filters = {}) {
  return movements.filter((mv) => {
    if (filters.year || filters.month) {
      if (!inPeriod(mv.date, filters)) return false;
    }
    if (filters.type && mv.type !== filters.type) return false;
    if (filters.unit && mv.unit !== filters.unit) return false;
    if (filters.category && mv.category !== filters.category) return false;
    if (filters.method && mv.method !== filters.method) return false;
    if (filters.scope && mv.scope !== filters.scope) return false;
    return true;
  });
}

export function sum(movements) {
  return movements.reduce((acc, mv) => acc + Number(mv.amount || 0), 0);
}

export function totals(movements) {
  const income = movements.reduce((acc, m) => acc + businessIncomeOf(m), 0);
  const expense = movements.reduce((acc, m) => acc + businessExpenseOf(m), 0);
  return { income: r2(income), expense: r2(expense), profit: r2(income - expense) };
}

/** Saldo por método de pago (histórico completo, no se filtra por periodo). */
export function computeBalances(movements, transfers) {
  const balances = Object.fromEntries(PAYMENT_METHODS.map((m) => [m.id, 0]));

  for (const mv of movements) {
    if (!mv.method || !(mv.method in balances)) continue;
    if (mv.type === 'income') balances[mv.method] += Number(mv.amount || 0);
    else if (mv.type === 'expense') balances[mv.method] -= Number(mv.amount || 0);
  }

  for (const tr of transfers) {
    const amt = Number(tr.amount || 0);
    if (tr.fromMethod in balances) balances[tr.fromMethod] -= amt;
    if (tr.toMethod in balances) balances[tr.toMethod] += amt;
  }

  const global = Object.values(balances).reduce((a, b) => a + b, 0);
  return { balances, global };
}

/**
 * Rentabilidad por unidad: ingresos de la unidad - gastos individuales de la
 * unidad - su parte de los gastos generales. Cada gasto general se reparte en
 * partes iguales entre las unidades activas en la fecha del gasto (dentro del
 * conjunto de movimientos dado, ya filtrado por periodo si aplica).
 */
export function computeProfitability(movements) {
  const incomeByUnit = Object.fromEntries(UNITS.map((u) => [u.id, 0]));
  const individualExpenseByUnit = Object.fromEntries(UNITS.map((u) => [u.id, 0]));
  const generalShareByUnit = Object.fromEntries(UNITS.map((u) => [u.id, 0]));
  let generalExpense = 0;

  for (const mv of movements) {
    const amt = Number(mv.amount || 0);
    if (mv.type === 'income' && mv.unit) {
      incomeByUnit[mv.unit] = (incomeByUnit[mv.unit] || 0) + businessIncomeOf(mv);
    } else if (mv.type === 'expense') {
      if (mv.scope === 'general') {
        generalExpense += amt;
        const units = activeUnits(mv.date);
        for (const u of units) generalShareByUnit[u.id] += amt / units.length;
      } else if (mv.unit && !isThirdPartyUnit(mv.unit)) {
        individualExpenseByUnit[mv.unit] = (individualExpenseByUnit[mv.unit] || 0) + amt;
      }
    }
  }

  const perUnit = Object.fromEntries(
    UNITS.map((u) => {
      const income = incomeByUnit[u.id] || 0;
      const individualExpense = individualExpenseByUnit[u.id] || 0;
      const generalShare = generalShareByUnit[u.id];
      const result = income - individualExpense - generalShare;
      return [u.id, { income, individualExpense, generalShare, result }];
    })
  );

  const globalIncome = Object.values(incomeByUnit).reduce((a, b) => a + b, 0);
  const globalIndividualExpense = Object.values(individualExpenseByUnit).reduce((a, b) => a + b, 0);
  const globalResult = globalIncome - globalIndividualExpense - generalExpense;

  return { perUnit, generalExpense, global: { income: globalIncome, individualExpense: globalIndividualExpense, generalExpense, result: globalResult } };
}

export function groupByMonth(movements) {
  const map = new Map();
  for (const mv of movements) {
    if (!mv.date) continue;
    const key = mv.date.slice(0, 7); // YYYY-MM
    if (!map.has(key)) map.set(key, { key, income: 0, expense: 0 });
    const entry = map.get(key);
    if (mv.type === 'income') entry.income = r2(entry.income + businessIncomeOf(mv));
    else entry.expense = r2(entry.expense + businessExpenseOf(mv));
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function groupByCategory(movements) {
  const map = new Map();
  for (const mv of movements.filter((m) => m.type === 'expense' && !isThirdPartyUnit(m.unit))) {
    const key = mv.category || 'Sin categoría';
    map.set(key, (map.get(key) || 0) + Number(mv.amount || 0));
  }
  return [...map.entries()].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
}

export function groupByMethod(movements) {
  const map = new Map();
  for (const mv of movements) {
    const key = mv.method || 'Sin método';
    if (!map.has(key)) map.set(key, { method: key, income: 0, expense: 0 });
    const entry = map.get(key);
    if (mv.type === 'income') entry.income += Number(mv.amount || 0);
    else entry.expense += Number(mv.amount || 0);
  }
  return [...map.values()];
}

export function groupByUnit(movements) {
  const map = new Map();
  for (const u of UNITS) map.set(u.id, { unit: u.id, income: 0, expense: 0 });
  for (const mv of movements) {
    if (!mv.unit || !map.has(mv.unit)) continue;
    const entry = map.get(mv.unit);
    if (mv.type === 'income') entry.income = r2(entry.income + businessIncomeOf(mv));
    else entry.expense = r2(entry.expense + businessExpenseOf(mv));
  }
  return [...map.values()];
}

/**
 * Resumen completo de una unidad de terceros (ej. La Bebada):
 * facturación bruta 100%, comisión (20%), parte del propietario (80%),
 * gastos de la lancha (a cargo del propietario), liquidaciones ya entregadas
 * y saldo neto por pagar al propietario.
 */
export function computeThirdPartySummary(movements, unitId = 'bebada') {
  const commissionPct = unitCommissionPct(unitId) || 20;
  const own = movements
    .filter((mv) => mv.unit === unitId)
    .slice()
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const incomes = [];
  const expenses = [];
  const payouts = [];
  const byMethodMap = new Map(
    PAYMENT_METHODS.map((m) => [
      m.id,
      { method: m.id, grossIncome: 0, commission: 0, ownerShare: 0, boatExpenses: 0, ownerPaid: 0, netDue: 0 },
    ])
  );

  let grossIncome = 0;
  let commission = 0;
  let ownerShare = 0;
  let ownerReimbursements = 0;
  let boatExpenses = 0;
  let ownerPaid = 0;

  for (const mv of own) {
    const amt = Number(mv.amount || 0);
    const mKey = mv.method || 'otros';
    if (!byMethodMap.has(mKey)) {
      byMethodMap.set(mKey, { method: mKey, grossIncome: 0, commission: 0, ownerShare: 0, boatExpenses: 0, ownerPaid: 0, netDue: 0 });
    }
    const mRow = byMethodMap.get(mKey);
    if (mv.type === 'income') {
      const isReimb = isThirdPartyReimbursement(mv);
      const rawGross = r2(amt);
      const netAmt = effectiveThirdPartyAmount(mv);
      const fxLoss = r2(Math.max(0, rawGross - netAmt));
      const comm = isReimb ? 0 : r2((netAmt * commissionPct) / 100);
      const owner = r2(netAmt - comm);
      if (isReimb) {
        ownerReimbursements += owner;
      } else {
        grossIncome += netAmt;
        commission += comm;
        ownerShare += owner;
      }
      mRow.grossIncome = r2(mRow.grossIncome + netAmt);
      mRow.commission = r2(mRow.commission + comm);
      mRow.ownerShare = r2(mRow.ownerShare + owner);
      incomes.push({ mv, gross: netAmt, rawGross, fxLoss, commission: comm, ownerShare: owner, isReimbursement: isReimb });
    } else if (mv.type === 'expense') {
      if (mv.category === LIQUIDACION_CATEGORY) {
        ownerPaid += amt;
        mRow.ownerPaid = r2(mRow.ownerPaid + amt);
        payouts.push(mv);
      } else {
        boatExpenses += amt;
        mRow.boatExpenses = r2(mRow.boatExpenses + amt);
        expenses.push(mv);
      }
    }
  }

  const byMethod = [...byMethodMap.values()]
    .map((m) => ({
      ...m,
      netDue: r2(m.ownerShare - m.boatExpenses - m.ownerPaid),
    }))
    .filter((m) => m.grossIncome > 0 || m.boatExpenses > 0 || m.ownerPaid > 0);

  grossIncome = r2(grossIncome);
  commission = r2(commission);
  ownerShare = r2(ownerShare);
  ownerReimbursements = r2(ownerReimbursements);
  boatExpenses = r2(boatExpenses);
  ownerPaid = r2(ownerPaid);
  const ownerNet = r2(ownerShare + ownerReimbursements - boatExpenses);
  const ownerDue = r2(ownerNet - ownerPaid);

  const tripCount = incomes.filter((i) => !i.isReimbursement).length;
  const perSalida = {
    tripCount,
    avgGross: tripCount > 0 ? r2(grossIncome / tripCount) : 0,
    avgExpense: tripCount > 0 ? r2(boatExpenses / tripCount) : 0,
    avgOwnerNet: tripCount > 0 ? r2(ownerNet / tripCount) : 0,
    expensePct: grossIncome > 0 ? r2((boatExpenses / grossIncome) * 100) : 0,
    ownerMarginPct: grossIncome > 0 ? r2((ownerNet / grossIncome) * 100) : 0,
  };

  const catMap = new Map();
  for (const e of expenses) {
    const key = e.category || 'Otros';
    catMap.set(key, r2((catMap.get(key) || 0) + Number(e.amount || 0)));
  }
  const expensesByCategory = [...catMap.entries()]
    .map(([category, amount]) => ({
      category,
      amount,
      pctOfExpenses: boatExpenses > 0 ? r2((amount / boatExpenses) * 100) : 0,
      pctOfGross: grossIncome > 0 ? r2((amount / grossIncome) * 100) : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    commissionPct,
    grossIncome,
    commission,
    ownerShare,
    ownerReimbursements,
    boatExpenses,
    ownerNet,
    ownerPaid,
    ownerDue,
    incomes,
    expenses,
    payouts,
    byMethod,
    perSalida,
    expensesByCategory,
  };
}

export const THIRD_PARTY_SALIDA_COSTS = {
  bebada: { marino: 50, muelle: 10, gasolina: 15, total: 75 },
};

const SPANISH_MONTHS = {
  ene: 1, enero: 1,
  feb: 2, febrero: 2,
  mar: 3, marzo: 3,
  abr: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6,
  jul: 7, julio: 7,
  ago: 8, agosto: 8,
  sep: 9, sept: 9, septiembre: 9,
  oct: 10, octubre: 10,
  nov: 11, noviembre: 11,
  dic: 12, diciembre: 12,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function resolveYearForMonth(mvDate, month, explicitYear) {
  if (explicitYear) return Number(explicitYear);
  const mvYear = Number((mvDate || '').slice(0, 4)) || new Date().getFullYear();
  const mvMonth = Number((mvDate || '').slice(5, 7)) || (new Date().getMonth() + 1);
  return month < mvMonth ? mvYear + 1 : mvYear;
}

/**
 * Extrae las fechas de salida (YYYY-MM-DD) mencionadas en la descripción/nota de un cobro de lancha.
 * Soporta rangos ("4–5 ene 2027", "4 y 5 de enero", "10 al 12 dic"), fechas sueltas ("8 dic") e ISO ("2027-01-04").
 */
export function extractSalidaDatesFromMovement(mv) {
  // Priorizamos la descripción para evitar capturar fechas de otros servicios (ej. Apto 3–6 ene en nota combinada).
  const sources = [String(mv.description || ''), String(mv.note || '')];
  const dates = new Set();

  for (const text of sources) {
    if (!text) continue;
    const before = dates.size;

    // 1) ISO YYYY-MM-DD
    const isoRe = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
    let m;
    while ((m = isoRe.exec(text)) !== null) {
      dates.add(`${m[1]}-${m[2]}-${m[3]}`);
    }

    // 2) Rango en el mismo mes: "4–5 ene 2027", "4-5 ene", "4 y 5 de enero 2027", "4 al 6 dic"
    const rangeRe = /\b(\d{1,2})\s*(?:[-–—]|\by\b|\bal\b)\s*(\d{1,2})\s*(?:de\s+)?(ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sept?(?:iembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)(?:\s+(?:de\s+)?(20\d{2}))?\b/gi;
    while ((m = rangeRe.exec(text)) !== null) {
      const d1 = Number(m[1]);
      const d2 = Number(m[2]);
      const month = SPANISH_MONTHS[m[3].toLowerCase()];
      if (!month || d1 < 1 || d1 > 31 || d2 < 1 || d2 > 31) continue;
      const yr = resolveYearForMonth(mv.date, month, m[4]);
      const start = Math.min(d1, d2);
      const end = Math.min(Math.max(d1, d2), start + 14);
      for (let d = start; d <= end; d++) {
        dates.add(`${yr}-${pad2(month)}-${pad2(d)}`);
      }
    }

    // 3) Fecha suelta: "8 dic", "4 de enero 2027" (solo si no cayó ya en un rango del mismo texto)
    if (dates.size === before) {
      const singleRe = /\b(\d{1,2})\s*(?:de\s+)?(ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sept?(?:iembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)(?:\s+(?:de\s+)?(20\d{2}))?\b/gi;
      while ((m = singleRe.exec(text)) !== null) {
        const d = Number(m[1]);
        const month = SPANISH_MONTHS[m[2].toLowerCase()];
        if (!month || d < 1 || d > 31) continue;
        const yr = resolveYearForMonth(mv.date, month, m[3]);
        dates.add(`${yr}-${pad2(month)}-${pad2(d)}`);
      }
    }

    // Si ya extrajimos fechas de la descripción, no mezclamos fechas de otros servicios en la nota.
    if (dates.size > 0) break;
  }

  return [...dates].sort();
}

/**
 * Calcula la reserva de gastos operativos futuros para una lancha de terceros (ej. La Bebada):
 *  - Salidas futuras detectadas en los cobros (fechas > hoy, deduplicadas por fecha para que Anticipo + Saldo no dupliquen) × $75/salida
 *  - Más cualquier gasto pendiente ya cargado en `scheduledPayments` para esa lancha (marino, muelle, gasolina, mantenimiento).
 */
export function computeThirdPartyReserve(movements, scheduledPayments = [], unitId = 'bebada', today = null) {
  const todayStr = today || new Date().toISOString().slice(0, 10);
  const costCfg = THIRD_PARTY_SALIDA_COSTS[unitId] || { marino: 50, muelle: 10, gasolina: 15, total: 75 };
  const futureDates = new Set();

  for (const mv of movements || []) {
    if (mv.type !== 'income' || mv.unit !== unitId) continue;
    const dates = extractSalidaDatesFromMovement(mv);
    for (const d of dates) {
      if (d > todayStr) futureDates.add(d);
    }
  }

  const upcomingDates = [...futureDates].sort();
  const upcomingCount = upcomingDates.length;
  const upcomingReserve = r2(upcomingCount * costCfg.total);

  const pendingScheduled = (scheduledPayments || [])
    .filter((p) => p.unit === unitId && p.status !== 'paid')
    .map((p) => {
      const remaining = r2(Math.max(0, Number(p.totalAmount || 0) - Number(p.paidAmount || 0)));
      return { ...p, remaining };
    })
    .filter((p) => p.remaining > 0);

  const pendingScheduledTotal = r2(pendingScheduled.reduce((s, p) => s + p.remaining, 0));
  const totalReserve = r2(upcomingReserve + pendingScheduledTotal);

  return {
    unitId,
    costCfg,
    upcomingDates,
    upcomingCount,
    upcomingReserve,
    pendingScheduled,
    pendingScheduledTotal,
    totalReserve,
  };
}

export function availableYears(movements, transfers = []) {
  const years = new Set();
  for (const mv of movements) if (mv.date) years.add(Number(mv.date.slice(0, 4)));
  for (const tr of transfers) if (tr.date) years.add(Number(tr.date.slice(0, 4)));
  const current = new Date().getFullYear();
  years.add(current);
  return [...years].sort((a, b) => b - a);
}

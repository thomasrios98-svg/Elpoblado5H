import {
  UNITS,
  PAYMENT_METHODS,
  LIQUIDACION_CATEGORY,
  activeUnits,
  isThirdPartyUnit,
  unitCommissionPct,
} from './constants.js';

const r2 = (v) => Math.round(v * 100) / 100;

/** Ingreso real para El Poblado 5H (en unidades de terceros solo cuenta la comisión). */
export function businessIncomeOf(mv) {
  if (mv.type !== 'income') return 0;
  const amt = Number(mv.amount || 0);
  if (isThirdPartyUnit(mv.unit)) return r2((amt * unitCommissionPct(mv.unit)) / 100);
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
      const comm = r2((amt * commissionPct) / 100);
      const owner = r2(amt - comm);
      grossIncome += amt;
      commission += comm;
      ownerShare += owner;
      mRow.grossIncome = r2(mRow.grossIncome + amt);
      mRow.commission = r2(mRow.commission + comm);
      mRow.ownerShare = r2(mRow.ownerShare + owner);
      incomes.push({ mv, gross: r2(amt), commission: comm, ownerShare: owner });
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
  boatExpenses = r2(boatExpenses);
  ownerPaid = r2(ownerPaid);
  const ownerNet = r2(ownerShare - boatExpenses);
  const ownerDue = r2(ownerNet - ownerPaid);

  const tripCount = incomes.length;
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

export function availableYears(movements, transfers = []) {
  const years = new Set();
  for (const mv of movements) if (mv.date) years.add(Number(mv.date.slice(0, 4)));
  for (const tr of transfers) if (tr.date) years.add(Number(tr.date.slice(0, 4)));
  const current = new Date().getFullYear();
  years.add(current);
  return [...years].sort((a, b) => b - a);
}

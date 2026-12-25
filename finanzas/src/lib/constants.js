export const UNITS = [
  { id: 'apto5h', label: 'Apto 5H' },
  { id: 'kichi', label: 'Kichi' },
  { id: 'yamaha', label: 'Yamaha' },
  // `since`: first day the unit shares general expenses. General expenses dated
  // before it are split only among the units that existed then.
  { id: 'lukisea', label: 'Luki Sea', since: '2026-12-15' },
  // Terceros: El Poblado 5H solo cobra 20% de comisión; el propietario asume el 100% de gastos.
  { id: 'bebada', label: 'La Bebada', thirdParty: true, commissionPct: 20, owner: 'Diego Martini' },
];

export const UNIT_LABELS = Object.fromEntries(UNITS.map((u) => [u.id, u.label]));
export const UNIT_BY_ID = Object.fromEntries(UNITS.map((u) => [u.id, u]));

export function isThirdPartyUnit(unitId) {
  return Boolean(unitId && UNIT_BY_ID[unitId]?.thirdParty);
}

export function unitCommissionPct(unitId) {
  return Number(UNIT_BY_ID[unitId]?.commissionPct || 0);
}

/** Detecta reembolsos, cruces o aportes del propietario en unidades de terceros (0% comisión). */
export function isThirdPartyReimbursement(mv) {
  if (!mv || mv.type !== 'income' || !isThirdPartyUnit(mv.unit)) return false;
  if (mv.noCommission === true) return true;
  return /\b(cruce|reembolso|abono\s+adelantos?|aporte\s+propietario)\b/i.test(mv.description || '');
}

/** Detecta cobros de paso directo (ej. lancha sustituta) que se quedan 100% en Operación sin repartir a Préstamo/Mant./Salario. */
export function isPassThroughIncome(mv) {
  if (!mv || mv.type !== 'income') return false;
  if (mv.passThrough === true) return true;
  return /\blancha\s+sustituta\b/i.test(mv.description || '');
}

export const PAYMENT_METHODS = [
  { id: 'pago_movil', label: 'Pago Móvil' },
  { id: 'zelle', label: 'Zelle' },
  { id: 'binance', label: 'Binance Pay (USDT)' },
  { id: 'tarjeta', label: 'Tarjeta internacional' },
  { id: 'efectivo', label: 'Efectivo' },
];

export const METHOD_LABELS = Object.fromEntries(PAYMENT_METHODS.map((m) => [m.id, m.label]));

export const EXPENSE_CATEGORIES = [
  'Mantenimiento',
  'Servicios (luz/agua/gas)',
  'Internet/Cable',
  'Limpieza',
  'Insumos',
  'Personal',
  'Comisiones',
  'Impuestos',
  'Seguros',
  'Marketing',
  'Reparaciones',
  'Marina/Muelle',
  'Gasolina',
  'Intereses',
  'Pago de préstamo',
  'Diferencia cambiaria',
  'Liquidación propietario',
  'Otros',
];

export const LIQUIDACION_CATEGORY = 'Liquidación propietario';

export const MOVEMENT_TYPES = [
  { id: 'income', label: 'Ingreso' },
  { id: 'expense', label: 'Gasto' },
];

export const EXPENSE_SCOPES = [
  { id: 'individual', label: 'Individual (de una unidad)' },
  { id: 'general', label: 'General (se reparte entre las unidades activas)' },
];

/** Units active on a given date (YYYY-MM-DD); general expenses are split evenly among owned units only. */
export function activeUnits(dateStr) {
  return UNITS.filter((u) => !u.thirdParty && (!u.since || !dateStr || dateStr >= u.since));
}

/**
 * Reparto de cobros (fase préstamo Luki Sea). Cada ingreso se reparte igual,
 * entre por donde entre. Los saldos empiezan en cero el 26/11/2026.
 */
export const REPARTO = {
  // Cuenta todo movimiento con fecha desde `startDate` (sirve también para lo
  // que se escribe por fuera de la app, sin fecha de creación), más lo creado
  // en la app después de `start`.
  startDate: '2026-11-26',
  start: '2026-11-25T21:36:00Z',
  pct: { pre: 23, mant: 22, sal: 17, ops: 38 },
  salarioTecho: 2500,
  prestamoMeta: 12000,
  interes: 240,
  primerInteres: '2026-12-20',
  interesCadaDias: 30,
};

export const REPARTO_SECTIONS = [
  { id: 'pre', label: 'Préstamo' },
  { id: 'mant', label: 'Mantenimiento' },
  { id: 'sal', label: 'Salario' },
  { id: 'ops', label: 'Operación' },
];

// Cuentas reales por sección. Chase guarda mantenimiento y operación juntos.
export const REPARTO_ACCOUNTS = [
  { id: 'usdt', label: 'Binance USDT', sec: 'pre' },
  { id: 'bofa6614', label: 'BofA 6614', sec: 'pre' },
  { id: 'sol', label: 'Binance SOL', sec: 'mant' },
  { id: 'chase_mant', label: 'Chase · mantenimiento', sec: 'mant' },
  { id: 'eth', label: 'Binance ETH', sec: 'sal' },
  { id: 'bofa4962', label: 'BofA 4962', sec: 'sal' },
  { id: 'btc', label: 'Binance BTC', sec: 'ops' },
  { id: 'chase_ops', label: 'Chase · operación', sec: 'ops' },
  { id: 'banesco', label: 'Bolívares (Bs)', sec: 'ops' },
  { id: 'efectivo', label: 'Efectivo Tucacas', sec: 'ops' },
];

// `ajuste` no es una cuenta: es el origen de un saldo inicial o una corrección.
export const REPARTO_AJUSTE = 'ajuste';

export const REPARTO_ACCOUNT_LABELS = {
  ...Object.fromEntries(REPARTO_ACCOUNTS.map((a) => [a.id, a.label])),
  [REPARTO_AJUSTE]: 'Saldo inicial / ajuste',
};

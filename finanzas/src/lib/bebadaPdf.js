import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { METHOD_LABELS } from './constants';
import { formatDate, formatMoney } from './format';

const NAVY = [30, 58, 95];
const TEAL = [14, 124, 134];
const GREEN = [47, 125, 95];
const RED = [184, 58, 58];
const SLATE = [100, 116, 139];
const DARK = [26, 35, 50];
const LIGHT_BG = [245, 248, 251];
const BORDER = [221, 229, 238];

const CHART_PALETTE = [
  '#0e7c86',
  '#1e3a5f',
  '#d97706',
  '#2f7d5f',
  '#6d4fc2',
  '#c0392b',
  '#0284c7',
  '#64748b',
];

function moneyStr(v) {
  return formatMoney(Number(v || 0));
}

function moneySigned(v) {
  const n = Number(v || 0);
  if (n < 0) return `-${formatMoney(Math.abs(n))}`;
  return formatMoney(n);
}

/**
 * Renderiza una gráfica de barras comparativa (Ingresos, Parte Diego, Gastos, Saldo)
 * en un canvas de alta resolución (3x) y devuelve un PNG dataURL para incrustar en jsPDF.
 */
function renderFinancialBarChart(summary) {
  const scale = 3;
  const W = 380;
  const H = 220;
  const canvas = document.createElement('canvas');
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);

  // Fondo blanco con borde sutil
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Título
  ctx.fillStyle = '#1e3a5f';
  ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('Resumen financiero del periodo (USD)', 12, 20);

  const items = [
    { label: 'Facturación', value: summary.grossIncome, color: '#1e3a5f' },
    { label: 'Parte Diego', value: summary.ownerShare + (summary.ownerReimbursements || 0), color: '#0e7c86' },
    { label: `Comisión ${summary.commissionPct}%`, value: summary.commission, color: '#2f7d5f' },
    { label: 'Gastos lancha', value: summary.boatExpenses, color: '#c0392b' },
  ];

  const maxVal = Math.max(10, ...items.map((i) => Math.abs(i.value)));
  const padLeft = 104;
  const padRight = 68;
  const barAreaW = W - padLeft - padRight;
  const startY = 44;
  const rowH = 38;
  const barH = 20;

  // Líneas guía verticales
  ctx.strokeStyle = '#eef2f6';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const x = padLeft + (barAreaW * i) / 4;
    ctx.beginPath();
    ctx.moveTo(x, startY - 6);
    ctx.lineTo(x, startY + items.length * rowH - 10);
    ctx.stroke();
  }

  items.forEach((item, idx) => {
    const y = startY + idx * rowH;
    const val = Math.max(0, Number(item.value || 0));
    const barW = val > 0 ? Math.max(4, (val / maxVal) * barAreaW) : 2;

    // Etiqueta izquierda
    ctx.fillStyle = '#334155';
    ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(item.label, padLeft - 10, y + 14);

    // Track gris
    ctx.fillStyle = '#f1f5f9';
    roundRect(ctx, padLeft, y, barAreaW, barH, 4);
    ctx.fill();

    // Barra coloreada
    ctx.fillStyle = item.color;
    roundRect(ctx, padLeft, y, barW, barH, 4);
    ctx.fill();

    // Valor derecha
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(moneyStr(val), padLeft + barAreaW + 8, y + 14);
  });

  // Pie explicativo
  ctx.textAlign = 'left';
  ctx.fillStyle = '#64748b';
  ctx.font = '9.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const note =
    (summary.ownerReimbursements || 0) > 0
      ? `* Parte Diego incluye ${moneyStr(summary.ownerReimbursements)} en abonos/cruces sin comisión.`
      : `* Comisión del ${summary.commissionPct}% aplicada solo sobre facturación de salidas.`;
  ctx.fillText(note, 12, H - 10);

  return canvas.toDataURL('image/png');
}

/**
 * Renderiza una gráfica de dona (Donut Chart) de gastos por categoría en alta resolución (3x).
 */
function renderExpensesDonutChart(summary) {
  const scale = 3;
  const W = 380;
  const H = 220;
  const canvas = document.createElement('canvas');
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#1e3a5f';
  ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('Distribución de gastos por categoría', 12, 20);

  const cats = summary.expensesByCategory || [];
  const total = Number(summary.boatExpenses || 0);

  if (cats.length === 0 || !(total > 0)) {
    ctx.fillStyle = '#f8fafc';
    roundRect(ctx, 16, 42, W - 32, H - 62, 8);
    ctx.fill();
    ctx.fillStyle = '#64748b';
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Sin gastos registrados en este periodo', W / 2, H / 2 + 8);
    return canvas.toDataURL('image/png');
  }

  // Agrupar si hay más de 6 categorías
  const top = cats.slice(0, 5);
  const rest = cats.slice(5);
  const slices = rest.length
    ? [
        ...top,
        {
          category: 'Otras',
          amount: rest.reduce((s, r) => s + r.amount, 0),
          pctOfExpenses: rest.reduce((s, r) => s + r.pctOfExpenses, 0),
        },
      ]
    : top;

  const cx = 86;
  const cy = 122;
  const outerR = 64;
  const innerR = 38;
  let angle = -Math.PI / 2;

  slices.forEach((s, idx) => {
    const frac = s.amount / total;
    const sweep = frac * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, outerR, angle, angle + sweep);
    ctx.closePath();
    ctx.fillStyle = CHART_PALETTE[idx % CHART_PALETTE.length];
    ctx.fill();
    angle += sweep;
  });

  // Hueco interior del donut
  ctx.beginPath();
  ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  // Total en el centro
  ctx.textAlign = 'center';
  ctx.fillStyle = '#64748b';
  ctx.font = '9px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('TOTAL', cx, cy - 5);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillText(moneyStr(total), cx, cy + 11);

  // Leyenda derecha
  const legX = 172;
  let legY = 56;
  const stepY = 26;
  ctx.textAlign = 'left';

  slices.forEach((s, idx) => {
    const color = CHART_PALETTE[idx % CHART_PALETTE.length];
    ctx.fillStyle = color;
    roundRect(ctx, legX, legY - 8, 10, 10, 2);
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    const label = s.category.length > 18 ? `${s.category.slice(0, 17)}…` : s.category;
    ctx.fillText(label, legX + 16, legY);

    ctx.fillStyle = '#64748b';
    ctx.font = '9.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText(`${moneyStr(s.amount)}  (${s.pctOfExpenses.toFixed(1)}%)`, legX + 16, legY + 12);

    legY += stepY;
  });

  return canvas.toDataURL('image/png');
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/**
 * Construye el documento jsPDF completo del reporte de La Bebada para Diego Martini.
 */
export function buildBebadaReportPDF({
  summary,
  allTime,
  reserve,
  periodTitle,
  showHistoricalNote = false,
  transferable = 0,
}) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentW = pageW - margin * 2;

  // ── 1. ENCABEZADO EJECUTIVO ────────────────────────────────────────────────
  doc.setFillColor(...NAVY);
  doc.rect(0, 0, pageW, 30, 'F');
  doc.setFillColor(...TEAL);
  doc.rect(0, 30, pageW, 2.2, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(17);
  doc.text('LA BEBADA — REPORTE DE GESTIÓN', margin, 13);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(215, 228, 242);
  doc.text('El Poblado 5H  ·  Propietario: Diego Martini  ·  Comisión de gestión: 20%', margin, 21);

  // Periodo y fecha a la derecha
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(periodTitle, pageW - margin, 13, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(200, 218, 236);
  const emitido = new Date().toLocaleDateString('es-VE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  doc.text(`Emitido: ${emitido}`, pageW - margin, 21, { align: 'right' });

  // ── 2. TARJETAS KPI (4 EN FILA) ────────────────────────────────────────────
  let y = 38;
  const gap = 3.5;
  const cardW = (contentW - gap * 3) / 4;
  const cardH = 22;

  const ownerPlusReimb = Math.round((summary.ownerShare + (summary.ownerReimbursements || 0)) * 100) / 100;
  const kpis = [
    {
      label: `FACTURACIÓN (${summary.perSalida.tripCount} ${summary.perSalida.tripCount === 1 ? 'SALIDA' : 'SALIDAS'})`,
      value: moneyStr(summary.grossIncome),
      sub: `Comisión 20%: ${moneyStr(summary.commission)}`,
      accent: NAVY,
      valColor: DARK,
    },
    {
      label: 'PARTE DIEGO + ABONOS',
      value: moneyStr(ownerPlusReimb),
      sub:
        (summary.ownerReimbursements || 0) > 0
          ? `80%: ${moneyStr(summary.ownerShare)} + Abonos: ${moneyStr(summary.ownerReimbursements)}`
          : `80% de salidas`,
      accent: TEAL,
      valColor: TEAL,
    },
    {
      label: 'GASTOS DE LA LANCHA',
      value: `-${moneyStr(summary.boatExpenses)}`,
      sub: `${summary.expenses.length} movimiento${summary.expenses.length === 1 ? '' : 's'}`,
      accent: RED,
      valColor: RED,
    },
    {
      label: summary.ownerDue >= 0 ? 'SALDO A FAVOR DIEGO' : 'SALDO POR CUBRIR',
      value: moneySigned(summary.ownerDue),
      sub: summary.ownerDue >= 0 ? 'En custodia / disponible' : 'Adelantos a reponer',
      accent: summary.ownerDue >= 0 ? GREEN : RED,
      valColor: summary.ownerDue >= 0 ? GREEN : RED,
    },
  ];

  kpis.forEach((k, idx) => {
    const x = margin + idx * (cardW + gap);
    doc.setFillColor(...LIGHT_BG);
    doc.setDrawColor(...BORDER);
    doc.setLineWidth(0.3);
    doc.roundedRect(x, y, cardW, cardH, 2.2, 2.2, 'FD');

    doc.setFillColor(...k.accent);
    doc.rect(x, y, cardW, 1.5, 'F');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.6);
    doc.setTextColor(...SLATE);
    doc.text(k.label, x + 3, y + 6.5);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12.5);
    doc.setTextColor(...k.valColor);
    doc.text(k.value, x + 3, y + 14);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.8);
    doc.setTextColor(...SLATE);
    doc.text(k.sub, x + 3, y + 19.2);
  });

  // ── 3. GRÁFICAS VISUALES (LADO A LADO) ─────────────────────────────────────
  y += cardH + 6;
  const chartGap = 4;
  const chartW = (contentW - chartGap) / 2;
  const chartH = chartW * (220 / 380); // ~51.5mm

  const barImg = renderFinancialBarChart(summary);
  const donutImg = renderExpensesDonutChart(summary);

  doc.setDrawColor(...BORDER);
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, y, chartW, chartH, 2, 2, 'S');
  doc.addImage(barImg, 'PNG', margin + 0.5, y + 0.5, chartW - 1, chartH - 1);

  doc.roundedRect(margin + chartW + chartGap, y, chartW, chartH, 2, 2, 'S');
  doc.addImage(donutImg, 'PNG', margin + chartW + chartGap + 0.5, y + 0.5, chartW - 1, chartH - 1);

  // ── 4. CUADRO DE LIQUIDACIÓN DEL PERIODO ───────────────────────────────────
  y += chartH + 7;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...NAVY);
  doc.text('Estado de cuenta y liquidación', margin, y);

  const liqRows = [
    [`Facturación bruta (${summary.perSalida.tripCount} salida${summary.perSalida.tripCount === 1 ? '' : 's'})`, moneyStr(summary.grossIncome)],
    [`Comisión de gestión El Poblado 5H (${summary.commissionPct}%)`, `-${moneyStr(summary.commission)}`],
    [`Parte del propietario (${100 - summary.commissionPct}%)`, moneyStr(summary.ownerShare)],
  ];
  if ((summary.ownerReimbursements || 0) > 0) {
    liqRows.push(['Abonos / cruces de Diego (0% comisión)', `+${moneyStr(summary.ownerReimbursements)}`]);
  }
  liqRows.push(['Gastos de la lancha (100% propietario)', `-${moneyStr(summary.boatExpenses)}`]);
  if (summary.ownerPaid > 0) {
    liqRows.push(['Liquidaciones ya entregadas a Diego', `-${moneyStr(summary.ownerPaid)}`]);
  }
  liqRows.push([
    summary.ownerDue >= 0 ? 'Saldo neto del periodo a favor de Diego' : 'Saldo neto del periodo (adelantos por cubrir)',
    moneySigned(summary.ownerDue),
  ]);
  if (reserve && reserve.totalReserve > 0) {
    const parts = [];
    if (reserve.upcomingCount > 0) parts.push(`${reserve.upcomingCount} salida(s) futura(s): ${moneyStr(reserve.upcomingReserve)}`);
    if (reserve.pendingScheduledTotal > 0) parts.push(`pagos programados: ${moneyStr(reserve.pendingScheduledTotal)}`);
    liqRows.push([`Reserva gastos próximos (${parts.join(' + ')})`, `-${moneyStr(reserve.totalReserve)}`]);
    liqRows.push(['Disponible real para transferir hoy', moneyStr(transferable)]);
  }

  autoTable(doc, {
    startY: y + 2.5,
    margin: { left: margin, right: margin },
    head: [['Concepto', 'Monto (USD)']],
    body: liqRows,
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 2.3, textColor: DARK, lineColor: BORDER, lineWidth: 0.2 },
    headStyles: { fillColor: NAVY, textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: {
      0: { cellWidth: 'auto' },
      1: { cellWidth: 36, halign: 'right', fontStyle: 'bold' },
    },
    didParseCell(data) {
      if (data.section === 'body') {
        const label = String(data.row.raw[0] || '');
        if (label.startsWith('Saldo neto') || label.startsWith('Disponible real')) {
          data.cell.styles.fillColor = [235, 244, 246];
          data.cell.styles.fontStyle = 'bold';
          if (data.column.index === 1) {
            data.cell.styles.textColor = String(data.row.raw[1]).startsWith('-') ? RED : GREEN;
          }
        }
      }
    },
  });

  y = doc.lastAutoTable.finalY + 5;

  // Nota de acumulado histórico si el reporte es semanal / mensual / rango
  if (showHistoricalNote && allTime && allTime.ownerDue !== summary.ownerDue) {
    if (y > pageH - 28) {
      doc.addPage();
      y = 18;
    }
    doc.setFillColor(240, 249, 250);
    doc.setDrawColor(...TEAL);
    doc.setLineWidth(0.35);
    doc.roundedRect(margin, y, contentW, 11, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(...TEAL);
    const histLabel =
      allTime.ownerDue >= 0
        ? `Saldo acumulado histórico total a favor de Diego: ${moneyStr(allTime.ownerDue)}`
        : `Saldo acumulado histórico total pendiente por cubrir: ${moneySigned(allTime.ownerDue)}`;
    doc.text(histLabel, margin + 4, y + 6.8);
    y += 16;
  }

  // ── 5. DETALLE DE SALIDAS, COBROS Y ABONOS ─────────────────────────────────
  if (summary.incomes.length > 0) {
    if (y > pageH - 42) {
      doc.addPage();
      y = 18;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(...NAVY);
    doc.text(`Salidas, cobros y abonos (${summary.incomes.length})`, margin, y);

    autoTable(doc, {
      startY: y + 2.5,
      margin: { left: margin, right: margin },
      head: [['Fecha', 'Descripción', 'Método', 'Neto USD', 'Comisión', 'Diego']],
      body: summary.incomes.map((item) => {
        let desc = item.isReimbursement ? `${item.mv.description} (sin comisión)` : item.mv.description;
        if (item.fxLoss >= 0.01) {
          desc += ` (BCV ${moneyStr(item.rawGross)} → neto USDT ${moneyStr(item.gross)})`;
        }
        return [
          formatDate(item.mv.date),
          desc,
          METHOD_LABELS[item.mv.method] || item.mv.method || '-',
          moneyStr(item.gross),
          moneyStr(item.commission),
          moneyStr(item.ownerShare),
        ];
      }),
      theme: 'striped',
      styles: { fontSize: 8, cellPadding: 2, textColor: DARK, lineColor: BORDER, lineWidth: 0.15 },
      headStyles: { fillColor: TEAL, textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        0: { cellWidth: 22 },
        2: { cellWidth: 26 },
        3: { cellWidth: 20, halign: 'right' },
        4: { cellWidth: 20, halign: 'right' },
        5: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
      },
    });
    y = doc.lastAutoTable.finalY + 7;
  }

  // ── 6. DETALLE DE GASTOS DE LA LANCHA ──────────────────────────────────────
  if (summary.expenses.length > 0) {
    if (y > pageH - 42) {
      doc.addPage();
      y = 18;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(...NAVY);
    doc.text(`Detalle de gastos de la lancha (${summary.expenses.length})`, margin, y);

    autoTable(doc, {
      startY: y + 2.5,
      margin: { left: margin, right: margin },
      head: [['Fecha', 'Categoría', 'Descripción', 'Método', 'Monto']],
      body: summary.expenses.map((e) => [
        formatDate(e.date),
        e.category || 'Otros',
        e.description || '',
        METHOD_LABELS[e.method] || e.method || '-',
        `-${moneyStr(e.amount)}`,
      ]),
      theme: 'striped',
      styles: { fontSize: 8, cellPadding: 2, textColor: DARK, lineColor: BORDER, lineWidth: 0.15 },
      headStyles: { fillColor: NAVY, textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        0: { cellWidth: 22 },
        1: { cellWidth: 28 },
        3: { cellWidth: 26 },
        4: { cellWidth: 22, halign: 'right', textColor: RED, fontStyle: 'bold' },
      },
    });
    y = doc.lastAutoTable.finalY + 7;
  }

  // ── 7. LIQUIDACIONES ENTREGADAS (SI HAY) ───────────────────────────────────
  if (summary.payouts.length > 0) {
    if (y > pageH - 36) {
      doc.addPage();
      y = 18;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(...NAVY);
    doc.text(`Liquidaciones entregadas a Diego (${summary.payouts.length})`, margin, y);

    autoTable(doc, {
      startY: y + 2.5,
      margin: { left: margin, right: margin },
      head: [['Fecha', 'Método', 'Nota / Concepto', 'Monto']],
      body: summary.payouts.map((p) => [
        formatDate(p.date),
        METHOD_LABELS[p.method] || p.method || '-',
        p.note || p.description || '-',
        moneyStr(p.amount),
      ]),
      theme: 'striped',
      styles: { fontSize: 8, cellPadding: 2, textColor: DARK },
      headStyles: { fillColor: GREEN, textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        0: { cellWidth: 24 },
        1: { cellWidth: 30 },
        3: { cellWidth: 24, halign: 'right', fontStyle: 'bold' },
      },
    });
    y = doc.lastAutoTable.finalY + 7;
  }

  // ── 8. PAGOS PENDIENTES PROGRAMADOS DE LA BEBADA (SI HAY) ──────────────────
  if (reserve && reserve.pendingScheduled && reserve.pendingScheduled.length > 0) {
    if (y > pageH - 36) {
      doc.addPage();
      y = 18;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(...NAVY);
    doc.text('Gastos pendientes programados (por vencer)', margin, y);

    autoTable(doc, {
      startY: y + 2.5,
      margin: { left: margin, right: margin },
      head: [['Concepto', 'Vencimiento', 'Pendiente']],
      body: reserve.pendingScheduled.map((p) => [
        p.title || '',
        p.dueDate ? formatDate(p.dueDate) : 'Sin fecha',
        moneyStr(p.remaining),
      ]),
      theme: 'grid',
      styles: { fontSize: 8, cellPadding: 2, textColor: DARK, lineColor: BORDER, lineWidth: 0.2 },
      headStyles: { fillColor: SLATE, textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        1: { cellWidth: 28 },
        2: { cellWidth: 26, halign: 'right', fontStyle: 'bold' },
      },
    });
  }

  // ── 9. PIE DE PÁGINA EN TODAS LAS PÁGINAS ──────────────────────────────────
  const pageCount = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setDrawColor(...BORDER);
    doc.setLineWidth(0.2);
    doc.line(margin, pageH - 12, pageW - margin, pageH - 12);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...SLATE);
    doc.text('El Poblado 5H  ·  Estado de cuenta La Bebada (Diego Martini)', margin, pageH - 7.5);
    doc.text(`Página ${i} de ${pageCount}`, pageW - margin, pageH - 7.5, { align: 'right' });
  }

  return doc;
}

export function downloadBebadaReportPDF(opts, filename = 'reporte_la_bebada.pdf') {
  const doc = buildBebadaReportPDF(opts);
  doc.save(filename);
}

export async function shareBebadaReportPDF(opts, filename = 'reporte_la_bebada.pdf') {
  const doc = buildBebadaReportPDF(opts);
  const blob = doc.output('blob');
  const file = new File([blob], filename, { type: 'application/pdf' });
  if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({
      title: `Reporte La Bebada — ${opts.periodTitle}`,
      text: `Estado de cuenta La Bebada (${opts.periodTitle})`,
      files: [file],
    });
    return 'shared';
  }
  doc.save(filename);
  return 'downloaded';
}

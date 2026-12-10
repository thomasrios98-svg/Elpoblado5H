import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useData } from '../context/DataContext';
import StatCard from '../components/StatCard';
import { computeReparto, sectionTotal } from '../lib/reparto';
import { formatMoney } from '../lib/format';
import { REPARTO_ACCOUNTS, REPARTO_SECTIONS } from '../lib/constants';

const r2 = (v) => Math.round(v * 100) / 100;

export default function Balances() {
  const { movements, repartoMovs, loading } = useData();

  const rep = useMemo(() => computeReparto(movements, repartoMovs), [movements, repartoMovs]);
  const { balances, thirdPartyDue } = rep;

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

import { ALLOWED_EMAIL, useAuth } from '../context/AuthContext';

export default function LoginScreen() {
  const { user, authLoading, signingIn, authError, signInWithGoogle, logout, switchAccount } = useAuth();

  if (authLoading) {
    return (
      <div className="login-shell">
        <div className="card login-card">
          <div className="login-brand">
            <strong>El Poblado 5H</strong>
            <span>Sistema financiero</span>
          </div>
          <p className="text-muted" style={{ margin: '12px 0 0', fontSize: 14 }}>
            Verificando sesión guardada…
          </p>
        </div>
      </div>
    );
  }

  const isWrongAccount = Boolean(user);

  return (
    <div className="login-shell">
      <div className="card login-card">
        <div className="login-brand">
          <strong>El Poblado 5H</strong>
          <span>Sistema financiero</span>
        </div>

        {isWrongAccount ? (
          <>
            <h1 style={{ fontSize: 20, marginTop: 16 }}>Acceso restringido</h1>
            <p className="text-muted" style={{ fontSize: 14, lineHeight: 1.5, margin: '8px 0 16px' }}>
              Iniciaste sesión con <strong>{user.email || 'una cuenta sin correo'}</strong>, pero este panel solo está
              autorizado para <strong>{ALLOWED_EMAIL}</strong>.
            </p>
            <div className="btn-row" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn" onClick={switchAccount} disabled={signingIn}>
                {signingIn ? 'Abriendo Google…' : 'Cambiar de cuenta'}
              </button>
              <button type="button" className="btn secondary" onClick={logout} disabled={signingIn}>
                Cerrar sesión
              </button>
            </div>
          </>
        ) : (
          <>
            <h1 style={{ fontSize: 20, marginTop: 16 }}>Iniciar sesión</h1>
            <p className="text-muted" style={{ fontSize: 14, lineHeight: 1.5, margin: '8px 0 18px' }}>
              Solo te pedirá acceso <strong>una vez por dispositivo</strong>. Tu sesión quedará guardada automáticamente
              al volver a abrir Finanzas.
            </p>
            <button
              type="button"
              className="btn"
              style={{ width: '100%', padding: '11px 16px' }}
              onClick={signInWithGoogle}
              disabled={signingIn}
            >
              {signingIn ? 'Conectando con Google…' : 'Continuar con Google'}
            </button>
          </>
        )}

        {authError && (
          <div className="login-error" role="alert">
            {authError}
          </div>
        )}
      </div>
    </div>
  );
}

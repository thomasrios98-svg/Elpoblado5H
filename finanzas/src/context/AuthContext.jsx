import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  getRedirectResult,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import { auth } from '../firebase';

export const ALLOWED_EMAIL = 'thomasrios98@gmail.com';

const AuthContext = createContext(null);

function isAllowedUser(user) {
  if (!user || !user.email || !user.emailVerified) return false;
  return user.email.trim().toLowerCase() === ALLOWED_EMAIL;
}

function formatAuthError(err) {
  const code = err?.code || '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Se cerró la ventana de inicio de sesión antes de completar el acceso.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'Este dominio no está autorizado en Firebase Authentication (Authentication → Settings → Authorized domains).';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'El acceso con Google aún no está activado en Firebase Console (Authentication → Sign-in method → Google).';
  }
  if (code === 'auth/network-request-failed') {
    return 'Error de conexión al verificar tu cuenta. Revisa tu internet e intenta de nuevo.';
  }
  return err?.message || 'No se pudo iniciar sesión con Google.';
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    let active = true;

    // Garantiza persistencia local (IndexedDB/localStorage) para no pedir login en cada visita.
    setPersistence(auth, browserLocalPersistence).catch((err) => {
      console.warn('[finanzas] No se pudo fijar browserLocalPersistence:', err);
    });

    getRedirectResult(auth).catch((err) => {
      if (active && err) setAuthError(formatAuthError(err));
    });

    const unsub = onAuthStateChanged(auth, (nextUser) => {
      if (!active) return;
      setUser(nextUser || null);
      setAuthLoading(false);
    });

    return () => {
      active = false;
      unsub();
    };
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setSigningIn(true);
    setAuthError('');
    try {
      // Llamar signInWithPopup de forma síncrona dentro del clic (sin await previo)
      // para que iOS Safari no bloquee el popup como fuera de gesto del usuario.
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({
        prompt: 'select_account',
        login_hint: ALLOWED_EMAIL,
      });
      try {
        await signInWithPopup(auth, provider);
      } catch (err) {
        if (err?.code === 'auth/popup-blocked') {
          await signInWithRedirect(auth, provider);
          return;
        }
        throw err;
      }
    } catch (err) {
      setAuthError(formatAuthError(err));
    } finally {
      setSigningIn(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setAuthError('');
    await signOut(auth);
  }, []);

  const switchAccount = useCallback(async () => {
    setAuthError('');
    try {
      await signOut(auth);
    } catch {
      // ignore signOut errors before opening account chooser
    }
    await signInWithGoogle();
  }, [signInWithGoogle]);

  const authorized = isAllowedUser(user);

  const value = useMemo(
    () => ({
      user,
      authorized,
      authLoading,
      signingIn,
      authError,
      signInWithGoogle,
      logout,
      switchAccount,
    }),
    [user, authorized, authLoading, signingIn, authError, signInWithGoogle, logout, switchAccount]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth debe usarse dentro de <AuthProvider>');
  return ctx;
}

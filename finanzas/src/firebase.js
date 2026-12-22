import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getFunctions } from 'firebase/functions';

// Reemplaza estos valores con la configuración de tu propio proyecto de Firebase
// (Project Settings > General > Your apps > SDK setup and configuration).
// Estos valores identifican el proyecto y NO son secretos: la seguridad real
// se controla con Firebase Auth y las reglas de Firestore (ver firestore.rules).
const configuredAuthDomain = import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'REEMPLAZAR';
const runtimeHost = typeof window !== 'undefined' ? window.location.hostname : '';
// En Firebase Hosting (.web.app), usar el mismo origen como authDomain evita el
// bloqueo de sessionStorage por storage partitioning en iOS Safari.
const authDomain =
  runtimeHost.endsWith('.web.app') || runtimeHost.endsWith('.firebaseapp.com')
    ? runtimeHost
    : configuredAuthDomain;

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || 'REEMPLAZAR',
  authDomain,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'REEMPLAZAR',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'REEMPLAZAR',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || 'REEMPLAZAR',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || 'REEMPLAZAR',
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const functions = getFunctions(app);
export const functionsEu = getFunctions(app, 'europe-west1');

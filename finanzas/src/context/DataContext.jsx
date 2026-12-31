import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  setDoc,
  onSnapshot,
  serverTimestamp,
  query,
  orderBy,
} from 'firebase/firestore';
import { db } from '../firebase';
import {
  clearLocalSheetsConfig,
  getSheetsConfig,
  pingSheetsWebhook,
  pushAllToSheet,
  pushDeleteToSheet,
  pushPagoDeleteToSheet,
  pushPagoUpsertToSheet,
  pushRepartoDeleteToSheet,
  pushRepartoUpsertToSheet,
  pushUpsertToSheet,
  saveLocalSheetsConfig,
} from '../lib/sheetsSync';

const DataContext = createContext(null);

export function DataProvider({ children }) {
  const [movements, setMovements] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [recurringPatterns, setRecurringPatterns] = useState([]);
  const [repartoMovs, setRepartoMovs] = useState([]);
  const [repartoError, setRepartoError] = useState(null);
  const [scheduledPayments, setScheduledPayments] = useState([]);
  const [scheduledError, setScheduledError] = useState(null);
  const [zarpes, setZarpes] = useState([]);
  const [bankAlerts, setBankAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [sheetsConfig, setSheetsConfig] = useState(() => getSheetsConfig());
  const [sheetsState, setSheetsState] = useState({
    status: 'idle', // 'idle' | 'syncing' | 'ok' | 'error'
    lastSyncedAt: null,
    error: null,
    pendingCount: 0,
  });

  const movementsRef = useRef([]);

  const runSheetSync = useCallback(async (taskFn) => {
    if (!getSheetsConfig().configured) return null;
    setSheetsState((s) => ({
      ...s,
      status: 'syncing',
      error: null,
      pendingCount: s.pendingCount + 1,
    }));
    try {
      const res = await taskFn();
      setSheetsState((s) => {
        const nextPending = Math.max(0, s.pendingCount - 1);
        return {
          ...s,
          status: nextPending > 0 ? 'syncing' : 'ok',
          lastSyncedAt: new Date().toISOString(),
          error: null,
          pendingCount: nextPending,
        };
      });
      return res;
    } catch (err) {
      const message = err?.message || 'Error al sincronizar con Google Sheets.';
      console.error('[finanzas] Google Sheets sync:', err);
      setSheetsState((s) => ({
        ...s,
        status: 'error',
        error: message,
        pendingCount: Math.max(0, s.pendingCount - 1),
      }));
      return null;
    }
  }, []);

  useEffect(() => {
    function handleError(source) {
      return (err) => {
        console.error(`[finanzas] Firestore (${source}):`, err);
        setError(err);
        setLoading(false);
      };
    }

    const unsubs = [
      onSnapshot(
        query(collection(db, 'movements'), orderBy('date', 'desc')),
        (snap) => {
          const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          movementsRef.current = docs;
          setMovements(docs);
          setLoading(false);
        },
        handleError('movements')
      ),
      onSnapshot(
        query(collection(db, 'transfers'), orderBy('date', 'desc')),
        (snap) => setTransfers(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
        handleError('transfers')
      ),
      onSnapshot(
        collection(db, 'recurringPatterns'),
        (snap) => setRecurringPatterns(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
        handleError('recurringPatterns')
      ),
      onSnapshot(
        query(collection(db, 'repartoMovs'), orderBy('fecha', 'desc')),
        (snap) => setRepartoMovs(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
        // Si las reglas de `repartoMovs` no están publicadas, solo falla el reparto.
        (err) => {
          console.error('[finanzas] Firestore (repartoMovs):', err);
          setRepartoError(err);
        }
      ),
      onSnapshot(
        collection(db, 'scheduledPayments'),
        (snap) => {
          setScheduledPayments(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
          setScheduledError(null);
        },
        (err) => {
          console.error('[finanzas] Firestore (scheduledPayments):', err);
          setScheduledError(err);
        }
      ),
      onSnapshot(
        collection(db, 'zarpes'),
        (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          list.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.departureTime || '').localeCompare(a.departureTime || ''));
          setZarpes(list);
        },
        (err) => console.error('[finanzas] Firestore (zarpes):', err)
      ),
      onSnapshot(
        collection(db, 'bankAlerts'),
        (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          list.sort((a, b) => (b.date || '').localeCompare(a.date || '') || Number(b.emailTs || 0) - Number(a.emailTs || 0));
          setBankAlerts(list);
        },
        (err) => console.error('[finanzas] Firestore (bankAlerts):', err)
      ),
    ];
    return () => unsubs.forEach((u) => u());
  }, []);

  const addMovement = useCallback(
    async (data) => {
      const clientCreatedAt = Date.now();
      const ref = await addDoc(collection(db, 'movements'), {
        ...data,
        clientCreatedAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      void runSheetSync(() => pushUpsertToSheet({ id: ref.id, ...data, repartido: Boolean(data.repartido) }));
      return ref;
    },
    [runSheetSync]
  );

  const updateMovement = useCallback(
    async (id, data) => {
      await updateDoc(doc(db, 'movements', id), { ...data, updatedAt: serverTimestamp() });
      const prev = movementsRef.current.find((m) => m.id === id) || {};
      const merged = { ...prev, ...data, id };
      if (merged.date && merged.type && merged.method && merged.amount) {
        void runSheetSync(() => pushUpsertToSheet(merged));
      }
    },
    [runSheetSync]
  );

  const deleteMovement = useCallback(
    async (id) => {
      await deleteDoc(doc(db, 'movements', id));
      void runSheetSync(() => pushDeleteToSheet(id));
    },
    [runSheetSync]
  );

  const syncAllToSheet = useCallback(
    () => runSheetSync(() => pushAllToSheet(movementsRef.current)),
    [runSheetSync]
  );

  const saveSheetsConfig = useCallback((cfg) => {
    const next = saveLocalSheetsConfig(cfg);
    setSheetsConfig(next);
    setSheetsState({ status: 'idle', lastSyncedAt: null, error: null, pendingCount: 0 });
    return next;
  }, []);

  const resetSheetsConfig = useCallback(() => {
    const next = clearLocalSheetsConfig();
    setSheetsConfig(next);
    setSheetsState({ status: 'idle', lastSyncedAt: null, error: null, pendingCount: 0 });
    return next;
  }, []);

  const testSheetsWebhook = useCallback((override) => pingSheetsWebhook(override), []);

  const sheetsSync = useMemo(
    () => ({
      ...sheetsConfig,
      ...sheetsState,
    }),
    [sheetsConfig, sheetsState]
  );

  const api = useMemo(
    () => ({
      movements,
      transfers,
      recurringPatterns,
      repartoMovs,
      repartoError,
      scheduledPayments,
      scheduledError,
      zarpes,
      bankAlerts,
      loading,
      error,
      sheetsSync,
      addMovement,
      updateMovement,
      deleteMovement,
      syncAllToSheet,
      saveSheetsConfig,
      resetSheetsConfig,
      testSheetsWebhook,
      addTransfer: (data) =>
        addDoc(collection(db, 'transfers'), { ...data, createdAt: serverTimestamp() }),
      updateTransfer: (id, data) => updateDoc(doc(db, 'transfers', id), data),
      deleteTransfer: (id) => deleteDoc(doc(db, 'transfers', id)),
      setRecurringPatternStatus: (key, status, meta) =>
        setDoc(
          doc(db, 'recurringPatterns', encodeURIComponent(key)),
          { key, status, ...meta, updatedAt: serverTimestamp() },
          { merge: true }
        ),
      addRepartoMov: async (data) => {
        const ref = await addDoc(collection(db, 'repartoMovs'), {
          ...data,
          clientCreatedAt: Date.now(),
          createdAt: serverTimestamp(),
        });
        if (getSheetsConfig().configured) {
          pushRepartoUpsertToSheet({ id: ref.id, ...data }).catch(() => {});
        }
        return ref;
      },
      updateRepartoMov: async (id, data) => {
        await updateDoc(doc(db, 'repartoMovs', id), { ...data, updatedAt: serverTimestamp() });
      },
      deleteRepartoMov: async (id) => {
        await deleteDoc(doc(db, 'repartoMovs', id));
        if (getSheetsConfig().configured) {
          pushRepartoDeleteToSheet(id).catch(() => {});
        }
      },
      addScheduledPayment: async (data) => {
        const clean = {
          ...data,
          paidAmount: Number(data.paidAmount || 0),
          status: data.status || 'pending',
        };
        const ref = await addDoc(collection(db, 'scheduledPayments'), {
          ...clean,
          createdAt: serverTimestamp(),
        });
        if (getSheetsConfig().configured) {
          pushPagoUpsertToSheet({ id: ref.id, ...clean }).catch(() => {});
        }
        return ref;
      },
      updateScheduledPayment: async (id, data) => {
        await updateDoc(doc(db, 'scheduledPayments', id), { ...data, updatedAt: serverTimestamp() });
        if (getSheetsConfig().configured) {
          const prev = scheduledPayments.find((p) => p.id === id) || {};
          pushPagoUpsertToSheet({ ...prev, ...data, id }).catch(() => {});
        }
      },
      deleteScheduledPayment: async (id) => {
        await deleteDoc(doc(db, 'scheduledPayments', id));
        if (getSheetsConfig().configured) {
          pushPagoDeleteToSheet(id).catch(() => {});
        }
      },
      updateZarpe: async (id, data) => {
        await updateDoc(doc(db, 'zarpes', id), { ...data, updatedAt: serverTimestamp() });
      },
      deleteZarpe: async (id) => {
        await deleteDoc(doc(db, 'zarpes', id));
      },
      updateBankAlert: async (id, data) => {
        await updateDoc(doc(db, 'bankAlerts', id), { ...data, updatedAt: serverTimestamp() });
      },
      deleteBankAlert: async (id) => {
        await deleteDoc(doc(db, 'bankAlerts', id));
      },
    }),
    [
      movements,
      transfers,
      recurringPatterns,
      repartoMovs,
      repartoError,
      scheduledPayments,
      scheduledError,
      zarpes,
      bankAlerts,
      loading,
      error,
      sheetsSync,
      addMovement,
      updateMovement,
      deleteMovement,
      syncAllToSheet,
      saveSheetsConfig,
      resetSheetsConfig,
      testSheetsWebhook,
    ]
  );

  return <DataContext.Provider value={api}>{children}</DataContext.Provider>;
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData debe usarse dentro de <DataProvider>');
  return ctx;
}

const DB_NAME = 'flowday-mobile-pwa';
const DB_VERSION = 1;
const STORE_PENDING = 'pendingEvents';

let dbPromise = null;

function getDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PENDING)) {
        db.createObjectStore(STORE_PENDING, { keyPath: 'event_id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexeddb_open_failed'));
  });

  return dbPromise;
}

async function runStore(mode, work) {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PENDING, mode);
    const store = tx.objectStore(STORE_PENDING);

    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error || new Error('indexeddb_tx_failed'));
    tx.onabort = () => reject(tx.error || new Error('indexeddb_tx_aborted'));

    work(store, resolve, reject);
  });
}

export async function getPendingEvents() {
  const db = await getDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PENDING, 'readonly');
    const store = tx.objectStore(STORE_PENDING);
    const req = store.getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result : [];
      rows.sort((a, b) => String(a.occurred_at || '').localeCompare(String(b.occurred_at || '')));
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('indexeddb_read_failed'));
  });
}

export async function putPendingEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return;
  await runStore('readwrite', (store) => {
    for (const event of events) {
      store.put(event);
    }
  });
}

export async function deletePendingEvents(eventIds) {
  if (!Array.isArray(eventIds) || eventIds.length === 0) return;
  await runStore('readwrite', (store) => {
    for (const id of eventIds) {
      store.delete(id);
    }
  });
}

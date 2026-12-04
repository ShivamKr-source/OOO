let opening: Promise<IDBDatabase> | undefined;

function openDatabase() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('field-atlas-web', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('private-state');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

async function transaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const database = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = database.transaction('private-state', mode);
    const request = work(tx.objectStore('private-state'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error('The offline save could not be completed.'));
    tx.onerror = () => reject(tx.error);
  });
}

export function readLocal<T>(key: string) {
  return transaction<T | undefined>('readonly', (store) => store.get(key));
}

export function saveLocal(key: string, value: unknown) {
  return transaction('readwrite', (store) => store.put(value, key));
}

export function removeLocal(key: string) {
  return transaction('readwrite', (store) => store.delete(key));
}

export function deviceId() {
  const stored = localStorage.getItem('field-atlas-device');
  if (stored) return stored;
  const next = crypto.randomUUID();
  localStorage.setItem('field-atlas-device', next);
  return next;
}

const DB_NAME = "zorvex_byok_vault_v1";
const DB_VERSION = 1;
const KEY_STORE = "device_keys";
const SECRET_STORE = "encrypted_secrets";
const DEVICE_KEY_ID = "aes_master";
const GEMINI_SECRET_ID = "user_gemini_key";

interface StoredSecretRecord {
  id: string;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
  maskedKey: string;
  validated: boolean;
  validatedAt: string | null;
}

export interface LoadedWebKeyRecord {
  apiKey: string;
  maskedKey: string;
  validated: boolean;
  validatedAt: string | null;
  storageLabel: string;
}

let memoryFallback: LoadedWebKeyRecord | null = null;

export function maskApiKey(rawKey: string): string {
  const k = rawKey.trim();
  if (!k) return "";
  if (k.length <= 10) return `${k.slice(0, 2)}••••${k.slice(-2)}`;
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

function canUseSecureBrowserVault(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof indexedDB !== "undefined" &&
    Boolean(window.crypto?.subtle) &&
    window.isSecureContext
  );
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) {
        db.createObjectStore(KEY_STORE);
      }
      if (!db.objectStoreNames.contains(SECRET_STORE)) {
        db.createObjectStore(SECRET_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open encrypted Web Vault"));
  });
}

async function getOrCreateDeviceCryptoKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, "readonly");
    const req = tx.objectStore(KEY_STORE).get(DEVICE_KEY_ID);
    req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
    req.onerror = () => reject(req.error);
  });

  if (existing) return existing;

  // Non-extractable AES-GCM-256 key stored directly inside browser IndexedDB
  const created = await window.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, "readwrite");
    const req = tx.objectStore(KEY_STORE).put(created, DEVICE_KEY_ID);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  return created;
}

export async function saveEncryptedWebKey(
  rawApiKey: string,
  validated: boolean
): Promise<LoadedWebKeyRecord> {
  const apiKey = rawApiKey.trim();
  const maskedKey = maskApiKey(apiKey);
  const validatedAt = validated ? new Date().toISOString() : null;

  if (!canUseSecureBrowserVault()) {
    memoryFallback = {
      apiKey,
      maskedKey,
      validated,
      validatedAt,
      storageLabel: "Session Memory (Secure context required for vault)",
    };
    return memoryFallback;
  }

  const db = await openVaultDb();
  try {
    const deviceKey = await getOrCreateDeviceCryptoKey(db);
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(apiKey);
    const ciphertext = await window.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      deviceKey,
      encoded
    );

    const record: StoredSecretRecord = {
      id: GEMINI_SECRET_ID,
      iv,
      ciphertext,
      maskedKey,
      validated,
      validatedAt,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SECRET_STORE, "readwrite");
      const req = tx.objectStore(SECRET_STORE).put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });

    const result: LoadedWebKeyRecord = {
      apiKey,
      maskedKey,
      validated,
      validatedAt,
      storageLabel: "Encrypted Browser Vault (AES-GCM 256)",
    };
    memoryFallback = result;
    return result;
  } finally {
    db.close();
  }
}

export async function loadEncryptedWebKey(): Promise<LoadedWebKeyRecord | null> {
  if (!canUseSecureBrowserVault()) {
    return memoryFallback;
  }

  try {
    const db = await openVaultDb();
    try {
      const record = await new Promise<StoredSecretRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(SECRET_STORE, "readonly");
        const req = tx.objectStore(SECRET_STORE).get(GEMINI_SECRET_ID);
        req.onsuccess = () => resolve(req.result as StoredSecretRecord | undefined);
        req.onerror = () => reject(req.error);
      });

      if (!record) return null;

      const deviceKey = await new Promise<CryptoKey | undefined>((resolve, reject) => {
        const tx = db.transaction(KEY_STORE, "readonly");
        const req = tx.objectStore(KEY_STORE).get(DEVICE_KEY_ID);
        req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
        req.onerror = () => reject(req.error);
      });

      if (!deviceKey) return null;

      const decryptedBuf = await window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: new Uint8Array(record.iv) },
        deviceKey,
        record.ciphertext
      );
      const apiKey = new TextDecoder().decode(decryptedBuf).trim();
      if (!apiKey) return null;

      return {
        apiKey,
        maskedKey: record.maskedKey || maskApiKey(apiKey),
        validated: Boolean(record.validated),
        validatedAt: record.validatedAt || null,
        storageLabel: "Encrypted Browser Vault (AES-GCM 256)",
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function removeEncryptedWebKey(): Promise<void> {
  memoryFallback = null;
  if (!canUseSecureBrowserVault()) return;

  try {
    const db = await openVaultDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(SECRET_STORE, "readwrite");
        const req = tx.objectStore(SECRET_STORE).delete(GEMINI_SECRET_ID);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore cleanup error
  }
}

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import { EXPLAIN_KEY_FILE, type KeyStore } from '../shared/assistant.ts';

/**
 * The Explain API key, encrypted with a secret the macOS Keychain holds for BitDog (Electron safeStorage). Only the
 * ciphertext is written, to BitDog's data folder; it is decrypted in memory when a request is sent.
 */
export function keychainStore(dataDir: string): KeyStore {
  const file = join(dataDir, EXPLAIN_KEY_FILE);
  return {
    get: () => {
      try {
        return safeStorage.decryptString(readFileSync(file)) || undefined;
      } catch {
        return undefined;
      }
    },
    set: (key) => {
      if (key === null) return rmSync(file, { force: true });
      if (!safeStorage.isEncryptionAvailable()) throw new Error('The keychain is not available, so the key was not saved.');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 });
    },
  };
}

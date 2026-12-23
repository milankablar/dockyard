import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  identityToRecipient as ageIdentityToRecipient,
  Decrypter,
  Encrypter,
  generateX25519Identity,
} from "age-encryption";
import { z } from "zod";

const SecretEntrySchema = z.object({
  value: z.string(),
  updatedAt: z.string(),
  fingerprint: z.string(),
});

const VaultStoreSchema = z.object({
  version: z.literal(1),
  system: z.record(z.string(), SecretEntrySchema),
  apps: z.record(z.string(), z.record(z.string(), SecretEntrySchema)),
});

export type SecretEntry = z.infer<typeof SecretEntrySchema>;
export type VaultStore = z.infer<typeof VaultStoreSchema>;

export interface SecretMetadata {
  key: string;
  updatedAt: string;
  fingerprint: string;
}

export interface AgeVaultOptions {
  vaultPath: string;
  masterKeyPath: string;
}

export function computeSecretFingerprint(key: string, value: string): string {
  const hash = createHash("sha256").update(`${key}\0${value}`).digest("hex");
  return `sha256:${hash.slice(0, 12)}`;
}

export async function generateMasterKey(): Promise<string> {
  return generateX25519Identity();
}

export async function identityToRecipient(identity: string): Promise<string> {
  return ageIdentityToRecipient(identity.trim());
}

export async function encryptVaultData(recipient: string, data: VaultStore): Promise<Uint8Array> {
  const validated = VaultStoreSchema.parse(data);
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient.trim());
  const plaintext = JSON.stringify(validated);
  return encrypter.encrypt(plaintext);
}

export async function decryptVaultData(
  identity: string,
  ciphertext: Uint8Array,
): Promise<VaultStore> {
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity.trim());
  const plaintext = await decrypter.decrypt(ciphertext, "text");
  const parsed: unknown = JSON.parse(plaintext);
  return VaultStoreSchema.parse(parsed);
}

function atomicWriteFile(filePath: string, data: string | Uint8Array, mode: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp.${randomUUID()}`;
  writeFileSync(tempPath, data, { mode });
  chmodSync(tempPath, mode);
  renameSync(tempPath, filePath);
}

function emptyStore(): VaultStore {
  return {
    version: 1,
    system: {},
    apps: {},
  };
}

function toMetadataList(entries: Record<string, SecretEntry>): SecretMetadata[] {
  return Object.entries(entries)
    .map(([key, entry]) => ({
      key,
      updatedAt: entry.updatedAt,
      fingerprint: entry.fingerprint,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Write-only encrypted secret vault backed by `age-encryption`.
 * Public listing methods expose only `{ key, updatedAt, fingerprint }` metadata.
 */
export class AgeVault {
  private readonly vaultPath: string;
  private readonly masterKeyPath: string;

  constructor(options: AgeVaultOptions) {
    this.vaultPath = options.vaultPath;
    this.masterKeyPath = options.masterKeyPath;
  }

  /**
   * Ensures a master key file (`0600`) and encrypted vault file exist.
   * Never stores `master.key` inside the data directory unless explicitly configured.
   */
  async ensureInitialized(): Promise<{ recipient: string; createdKey: boolean }> {
    let createdKey = false;
    let identity: string;

    if (existsSync(this.masterKeyPath)) {
      identity = readFileSync(this.masterKeyPath, "utf8").trim();
    } else {
      identity = await generateMasterKey();
      const keyDir = dirname(this.masterKeyPath);
      mkdirSync(keyDir, { recursive: true, mode: 0o700 });
      atomicWriteFile(this.masterKeyPath, `${identity}\n`, 0o600);
      createdKey = true;
    }

    const recipient = await identityToRecipient(identity);

    if (!existsSync(this.vaultPath)) {
      const ciphertext = await encryptVaultData(recipient, emptyStore());
      atomicWriteFile(this.vaultPath, ciphertext, 0o600);
    }

    return { recipient, createdKey };
  }

  private loadIdentity(): string {
    if (!existsSync(this.masterKeyPath)) {
      throw new Error(`Vault master key not found at "${this.masterKeyPath}"`);
    }
    const identity = readFileSync(this.masterKeyPath, "utf8").trim();
    if (!identity.startsWith("AGE-SECRET-KEY-")) {
      throw new Error("Vault master key file does not contain a valid age identity");
    }
    return identity;
  }

  private async readStore(): Promise<VaultStore> {
    if (!existsSync(this.vaultPath)) {
      return emptyStore();
    }
    const identity = this.loadIdentity();
    const raw = readFileSync(this.vaultPath);
    return decryptVaultData(identity, new Uint8Array(raw));
  }

  private async writeStore(store: VaultStore): Promise<void> {
    const identity = this.loadIdentity();
    const recipient = await identityToRecipient(identity);
    const ciphertext = await encryptVaultData(recipient, store);
    atomicWriteFile(this.vaultPath, ciphertext, 0o600);
  }

  // --- Write-only metadata listing API (NEVER returns plaintext values) ---

  async listSystemSecretKeys(): Promise<SecretMetadata[]> {
    const store = await this.readStore();
    return toMetadataList(store.system);
  }

  async listAppSecretKeys(slug: string): Promise<SecretMetadata[]> {
    const store = await this.readStore();
    return toMetadataList(store.apps[slug] ?? {});
  }

  // --- Secret mutation API ---

  async setSystemSecret(key: string, value: string): Promise<SecretMetadata> {
    const store = await this.readStore();
    const updatedAt = new Date().toISOString();
    const fingerprint = computeSecretFingerprint(key, value);
    store.system[key] = { value, updatedAt, fingerprint };
    await this.writeStore(store);
    return { key, updatedAt, fingerprint };
  }

  async deleteSystemSecret(key: string): Promise<boolean> {
    const store = await this.readStore();
    if (!(key in store.system)) {
      return false;
    }
    delete store.system[key];
    await this.writeStore(store);
    return true;
  }

  async setAppSecret(slug: string, key: string, value: string): Promise<SecretMetadata> {
    const store = await this.readStore();
    const updatedAt = new Date().toISOString();
    const fingerprint = computeSecretFingerprint(key, value);
    const appSecrets = store.apps[slug] ?? {};
    appSecrets[key] = { value, updatedAt, fingerprint };
    store.apps[slug] = appSecrets;
    await this.writeStore(store);
    return { key, updatedAt, fingerprint };
  }

  async setAppSecrets(slug: string, entries: Record<string, string>): Promise<SecretMetadata[]> {
    const store = await this.readStore();
    const updatedAt = new Date().toISOString();
    const appSecrets = store.apps[slug] ?? {};
    const result: SecretMetadata[] = [];

    for (const [key, value] of Object.entries(entries)) {
      const fingerprint = computeSecretFingerprint(key, value);
      appSecrets[key] = { value, updatedAt, fingerprint };
      result.push({ key, updatedAt, fingerprint });
    }
    store.apps[slug] = appSecrets;
    await this.writeStore(store);
    return result.sort((a, b) => a.key.localeCompare(b.key));
  }

  async deleteAppSecret(slug: string, key: string): Promise<boolean> {
    const store = await this.readStore();
    const appSecrets = store.apps[slug];
    if (!appSecrets || !(key in appSecrets)) {
      return false;
    }
    delete appSecrets[key];
    if (Object.keys(appSecrets).length === 0) {
      delete store.apps[slug];
    }
    await this.writeStore(store);
    return true;
  }

  async deleteAllAppSecrets(slug: string): Promise<void> {
    const store = await this.readStore();
    if (slug in store.apps) {
      delete store.apps[slug];
      await this.writeStore(store);
    }
  }

  // --- Internal runtime injection API (engine use only, never expose over HTTP) ---

  async getSystemSecret(key: string): Promise<string | undefined> {
    const store = await this.readStore();
    return store.system[key]?.value;
  }

  async getAppSecretsForRuntime(slug: string): Promise<Record<string, string>> {
    const store = await this.readStore();
    const appSecrets = store.apps[slug] ?? {};
    const out: Record<string, string> = {};
    for (const [key, entry] of Object.entries(appSecrets)) {
      out[key] = entry.value;
    }
    return out;
  }
}

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgeVault,
  decryptVaultData,
  encryptVaultData,
  generateMasterKey,
  identityToRecipient,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockyard-vault-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("AgeVault & pure age encryption", () => {
  it("generates X25519 keys, round-trips encryption, and rejects wrong keys", async () => {
    const identity = await generateMasterKey();
    expect(identity.startsWith("AGE-SECRET-KEY-1")).toBe(true);

    const recipient = await identityToRecipient(identity);
    expect(recipient.startsWith("age1")).toBe(true);

    const payload = {
      version: 1 as const,
      system: {
        CF_API_TOKEN: {
          value: "super-secret-cf-token",
          updatedAt: "2026-12-23T19:00:00.000Z",
          fingerprint: "sha256:abcdef123456",
        },
      },
      apps: {},
    };

    const ciphertext = await encryptVaultData(recipient, payload);
    const ciphertextText = new TextDecoder().decode(ciphertext);
    expect(ciphertextText).not.toContain("super-secret-cf-token");

    const decrypted = await decryptVaultData(identity, ciphertext);
    expect(decrypted).toEqual(payload);

    const wrongIdentity = await generateMasterKey();
    await expect(decryptVaultData(wrongIdentity, ciphertext)).rejects.toThrow();
  });

  it("stores master key separately with 0600 perms, writes atomically, and never leaks plaintext in metadata listings", async () => {
    const dir = createTempDir();
    const keysDir = join(dir, "keys");
    const dataDir = join(dir, "data");
    const masterKeyPath = join(keysDir, "master.key");
    const vaultPath = join(dataDir, "secrets.enc");

    const vault = new AgeVault({ vaultPath, masterKeyPath });
    const init = await vault.ensureInitialized();
    expect(init.createdKey).toBe(true);
    expect(init.recipient.startsWith("age1")).toBe(true);

    // Verify 0600 permissions on master key & vault file on POSIX
    const keyMode = statSync(masterKeyPath).mode & 0o777;
    const vaultMode = statSync(vaultPath).mode & 0o777;
    expect(keyMode).toBe(0o600);
    expect(vaultMode).toBe(0o600);

    const secretVal = "sk-live-very-sensitive-value-999";
    await vault.setSystemSecret("GITHUB_WEBHOOK_SECRET", "whsec_top_secret");
    await vault.setAppSecret("my-app", "OPENAI_API_KEY", secretVal);
    await vault.setAppSecrets("my-app", {
      DATABASE_URL: "file:/data/app.db",
      SESSION_SECRET: "session_xyz",
    });

    // Ensure no plaintext exists in the encrypted file on disk
    const rawCiphertext = readFileSync(vaultPath, "utf8");
    expect(rawCiphertext).not.toContain(secretVal);
    expect(rawCiphertext).not.toContain("whsec_top_secret");

    // Ensure atomic writes left zero temp files behind
    expect(readdirSync(dataDir)).toEqual(["secrets.enc"]);
    expect(readdirSync(keysDir)).toEqual(["master.key"]);

    // Write-only metadata listing API must NEVER include plaintext values
    const appMeta = await vault.listAppSecretKeys("my-app");
    expect(appMeta.map((m) => m.key)).toEqual(["DATABASE_URL", "OPENAI_API_KEY", "SESSION_SECRET"]);
    const serializedMeta = JSON.stringify(appMeta);
    expect(serializedMeta).not.toContain(secretVal);
    expect(serializedMeta).not.toContain("session_xyz");
    for (const item of appMeta) {
      expect(item.fingerprint.startsWith("sha256:")).toBe(true);
      expect(Object.keys(item).sort()).toEqual(["fingerprint", "key", "updatedAt"]);
    }

    const sysMeta = await vault.listSystemSecretKeys();
    expect(sysMeta.map((m) => m.key)).toEqual(["GITHUB_WEBHOOK_SECRET"]);
    expect(JSON.stringify(sysMeta)).not.toContain("whsec_top_secret");

    // Internal runtime injection returns plaintext values
    expect(await vault.getSystemSecret("GITHUB_WEBHOOK_SECRET")).toBe("whsec_top_secret");
    expect(await vault.getAppSecretsForRuntime("my-app")).toEqual({
      DATABASE_URL: "file:/data/app.db",
      OPENAI_API_KEY: secretVal,
      SESSION_SECRET: "session_xyz",
    });

    // Deletion works cleanly for both app and system secrets
    expect(await vault.deleteAppSecret("my-app", "SESSION_SECRET")).toBe(true);
    expect(await vault.deleteAppSecret("my-app", "DOES_NOT_EXIST")).toBe(false);
    expect((await vault.listAppSecretKeys("my-app")).map((m) => m.key)).toEqual([
      "DATABASE_URL",
      "OPENAI_API_KEY",
    ]);

    expect(await vault.deleteSystemSecret("GITHUB_WEBHOOK_SECRET")).toBe(true);
    expect(await vault.deleteSystemSecret("GITHUB_WEBHOOK_SECRET")).toBe(false);
    expect(await vault.deleteSystemSecret("NON_EXISTENT_SYSTEM_KEY")).toBe(false);
    expect(await vault.getSystemSecret("GITHUB_WEBHOOK_SECRET")).toBeUndefined();
    expect(await vault.listSystemSecretKeys()).toEqual([]);
  });
});

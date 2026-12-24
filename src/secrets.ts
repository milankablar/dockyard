import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ALGO = "aes-256-gcm";

export class SecretBox {
  private readonly key: Buffer;

  constructor(keyDir: string) {
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(keyDir, "master.key");
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length !== 32) {
        throw new Error("Invalid master.key length (expected 32 bytes)");
      }
      this.key = buf;
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, `${this.key.toString("hex")}\n`, { mode: 0o600 });
    }
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGO, this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
  }

  decrypt(blob: string): string {
    const parts = blob.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
      throw new Error("Unsupported secret envelope");
    }
    const iv = Buffer.from(parts[1] ?? "", "base64");
    const tag = Buffer.from(parts[2] ?? "", "base64");
    const ct = Buffer.from(parts[3] ?? "", "base64");
    const decipher = crypto.createDecipheriv(ALGO, this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  }

  decryptMap(encMap: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(encMap)) {
      out[k] = this.decrypt(v);
    }
    return out;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function generateToken(prefix = "dy"): string {
  return `${prefix}_${crypto.randomBytes(24).toString("hex")}`;
}

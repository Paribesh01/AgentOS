import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** Credentials for an MCP server: env vars (stdio) or headers (HTTP). Never sent to the LLM. */
export interface McpAuth {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

function key(secret = process.env.ENCRYPTION_KEY): Buffer {
  if (!secret || secret.length < 16) throw new Error("ENCRYPTION_KEY must be set (16+ chars) to store MCP credentials");
  return createHash("sha256").update(secret).digest();
}

/** AES-256-GCM. Format: v1:<iv>:<tag>:<ciphertext>, base64 parts. */
export function encryptSecret(plaintext: string, secret?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function decryptSecret(blob: string, secret?: string): string {
  const [v, iv, tag, data] = blob.split(":");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", key(secret), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export const encryptAuth = (auth: McpAuth, secret?: string) => encryptSecret(JSON.stringify(auth), secret);
export const decryptAuth = (blob: string | null | undefined, secret?: string): McpAuth =>
  blob ? (JSON.parse(decryptSecret(blob, secret)) as McpAuth) : {};

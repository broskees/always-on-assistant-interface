// The device identity OpenClaw's Gateway pairs with: an Ed25519 key that signs
// each connection's challenge (OpenClaw docs, "Gateway protocol auth").

/** An Ed25519 private key in JWK form. */
export interface PrivateKeyJwk {
  kty?: string;
  crv?: string;
  x?: string;
  d?: string;
}

/** Holds the private key. Keep it where the host keeps other secrets. */
export interface DeviceIdentity {
  /** The private key as a JWK; it includes the public key. */
  privateKey: PrivateKeyJwk;
}

export interface SignedDevice {
  id: string;
  publicKey: string;
  signature: string;
  signedAt: number;
  nonce: string;
}

export interface DeviceClaims {
  clientId: string;
  clientMode: string;
  role: string;
  scopes: readonly string[];
  token: string;
  platform: string;
  signedAt: number;
  nonce: string;
}

export async function createDeviceIdentity(): Promise<DeviceIdentity> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new TypeError("Ed25519 did not give a key pair.");
  const { kty, crv, x, d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as PrivateKeyJwk;
  return { privateKey: { kty, crv, x, d } as PrivateKeyJwk };
}

export async function signDevice({ privateKey }: DeviceIdentity, claims: DeviceClaims): Promise<SignedDevice> {
  const publicKey = privateKey.x;
  if (publicKey === undefined) throw new TypeError("The device identity is not an Ed25519 private key.");
  const id = await sha256Hex(fromBase64Url(publicKey));
  // The Gateway's "v3" payload. The last field, deviceFamily, is not sent.
  const { clientId, clientMode, role, scopes, signedAt, token, nonce, platform } = claims;
  const payload = ["v3", id, clientId, clientMode, role, scopes.join(","), String(signedAt), token, nonce, platform.toLowerCase(), ""].join("|");
  const key = await crypto.subtle.importKey("jwk", privateKey, "Ed25519", false, ["sign"]);
  const signature = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(payload));
  return { id, publicKey, signature: toBase64Url(new Uint8Array(signature)), signedAt, nonce };
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

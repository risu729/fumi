/** The browser's side of Web Push, for tests: synthetic keys only. */
export const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
export const bytes = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

/** A browser's side of a subscription: its key pair, its secret and what it sends to fumi. */
export async function pushDevice(path: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    pair,
    publicKey,
    auth,
    subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
      keys: { p256dh: base64url(publicKey), auth: base64url(auth) },
    },
  };
}

const hkdf = async (salt: Uint8Array, ikm: ArrayBuffer, info: Uint8Array, length: number) =>
  crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]),
    length * 8,
  );
const text = (value: string) => new TextEncoder().encode(value);

/** Opens an aes128gcm push body as the browser does (RFC 8291) and returns its text. */
export async function openPush(
  body: Uint8Array,
  to: Awaited<ReturnType<typeof pushDevice>>,
): Promise<string> {
  const salt = body.slice(0, 16);
  const keyLength = body[20]!;
  const serverKey = body.slice(21, 21 + keyLength);
  const server = await crypto.subtle.importKey(
    "raw",
    serverKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = await crypto.subtle.deriveBits(
    // The Workers types spell this Web Crypto field "$public"; the runtime reads "public".
    { name: "ECDH", public: server } as unknown as SubtleCryptoDeriveKeyAlgorithm,
    to.pair.privateKey,
    256,
  );
  const ikm = await hkdf(
    to.auth,
    shared,
    new Uint8Array([...text("WebPush: info\0"), ...to.publicKey, ...serverKey]),
    32,
  );
  const key = await hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce },
      await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]),
      body.slice(21 + keyLength),
    ),
  );
  // The text ends at the last 0x02; zero padding follows it.
  return new TextDecoder().decode(plain.slice(0, plain.lastIndexOf(2)));
}

/** A key pair as the secret `WEB_PUSH_VAPID` holds it. */
export async function vapidPair() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  return {
    publicKey: base64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateKey: ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!,
  };
}

import { readFile, readdir } from "node:fs/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// The production build as Miniflare can run it: every module of the Worker bundle (the
// web client is a separate chunk behind a dynamic import, the BIMI renderer a wasm
// module) and the web client's files.
export const output = ".cloudflare/output/v1/workers/default";

export async function readBuiltWorker() {
  const config = JSON.parse(await readFile(`${output}/worker.config.json`, "utf8"));
  const modules = {};
  const entries = await readdir(`${output}/bundle`, { recursive: true, withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map(async (entry) => {
        const path = `${entry.parentPath}/${entry.name}`;
        modules[path.slice(`${output}/bundle/`.length)] = {
          type: "esm",
          contents: await readFile(path, "utf8"),
        };
      }),
  );
  // Modules the build declares by type (the logo renderer's wasm), as built.
  await Promise.all(
    Object.entries(config.manifest?.modules ?? {}).map(async ([name, { type }]) => {
      modules[name] = {
        type,
        contents: new Uint8Array(await readFile(`${output}/bundle/${name}`)),
      };
    }),
  );
  config.manifest = { mainModule: "index.js", modules };
  config.assets = { ...config.assets, directory: `${output}/assets`, hasUserWorker: true };
  return config;
}

/** A stand-in for the tayori Worker that the build binds; it accepts no notification. */
export function syntheticTayori(config) {
  return {
    config: {
      name: "tayori",
      compatibilityDate: config.compatibilityDate,
      exports: { FumiNotification: { type: "worker" } },
      manifest: {
        mainModule: "tayori.js",
        modules: {
          "tayori.js": {
            type: "esm",
            contents: `import { WorkerEntrypoint } from "cloudflare:workers";
              export class FumiNotification extends WorkerEntrypoint {
                async notify() { return false; }
              }
              export default { fetch: () => new Response(null, { status: 503 }) };`,
          },
        },
      },
    },
  };
}

/**
 * A synthetic Access issuer for the built Worker: text bindings for the API origin and
 * the grants, a Miniflare outbound handler that serves the issuer's public key and
 * refuses every other request, and a signer for that key.
 */
export async function syntheticAccess(config, grants, origin = "https://mail.example.invalid") {
  const issuer = "https://synthetic.cloudflareaccess.com";
  const audience = "synthetic-app";
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "synthetic-key" };
  const text = {
    API_ORIGIN: origin,
    ACCESS_ISSUER: issuer,
    ACCESS_AUDIENCE: audience,
    MAIL_GRANTS: JSON.stringify(grants),
  };
  for (const [name, value] of Object.entries(text)) config.env[name] = { type: "text", value };
  return {
    origin,
    outboundService: {
      type: "fetcher",
      handler: (request) =>
        request.url === `${issuer}/cdn-cgi/access/certs`
          ? Response.json({ keys: [jwk] })
          : new Response(null, { status: 502 }),
    },
    token: (sub) =>
      new SignJWT({ type: "app", sub })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(keys.privateKey),
  };
}

/**
 * A synthetic VAPID key pair as the WEB_PUSH_VAPID secret holds it: the public key as an
 * uncompressed P-256 point and the private scalar, both base64url.
 */
export async function syntheticVapid() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const point = Buffer.from(await crypto.subtle.exportKey("raw", publicKey));
  const { d } = await crypto.subtle.exportKey("jwk", privateKey);
  return JSON.stringify({ publicKey: point.toString("base64url"), privateKey: d });
}

/**
 * A stand-in for Cloudflare Access in front of the built Worker: it adds the signed
 * identity header to every request, as Access does once the owner has signed in. List it
 * first in Miniflare's workers so the browser's requests reach it.
 */
export function syntheticAccessFront(config, jwt) {
  return {
    config: {
      name: "synthetic-access",
      compatibilityDate: config.compatibilityDate,
      env: {
        APP: { type: "worker", worker: config.name },
        JWT: { type: "text", value: jwt },
      },
      manifest: {
        mainModule: "access.js",
        modules: {
          "access.js": {
            type: "esm",
            contents: `export default {
              fetch(request, env) {
                const headers = new Headers(request.headers);
                headers.set("cf-access-jwt-assertion", env.JWT);
                return env.APP.fetch(new Request(request, { headers }));
              },
            };`,
          },
        },
      },
    },
  };
}

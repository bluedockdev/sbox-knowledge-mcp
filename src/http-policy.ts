import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const hash = (value: string) => createHash("sha256").update(value).digest();
const entries = (value?: string) => (value ?? "").split(",").map(item => item.trim()).filter(Boolean);

function authority(value: string): URL | undefined {
  if (!value || /[\s/\\@?#]/.test(value)) return;
  try { return new URL(`http://${value}`); }
  catch { return; }
}

function origin(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.origin === value) return url;
  } catch { /* An invalid origin never matches the policy. */ }
}

export function httpPolicy(env: NodeJS.ProcessEnv) {
  const extraHosts = entries(env.SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS).map(value => {
    const url = authority(value);
    if (!url) throw new Error("SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS requires hostnames or host:port entries");
    return { hostname: url.hostname, port: /:\d+$/.test(value) ? url.port || "80" : undefined };
  });
  const extraOrigins = new Set(entries(env.SBOX_KNOWLEDGE_HTTP_ALLOWED_ORIGINS).map(value => {
    if (!origin(value)) throw new Error("SBOX_KNOWLEDGE_HTTP_ALLOWED_ORIGINS requires exact HTTP(S) origins");
    return value;
  }));
  const token = env.SBOX_KNOWLEDGE_HTTP_TOKEN;
  if (extraHosts.some(item => !loopback.has(item.hostname)) && !token) {
    throw new Error("External hostnames require SBOX_KNOWLEDGE_HTTP_TOKEN and a TLS reverse proxy");
  }
  const expected = token ? hash(`Bearer ${token}`) : undefined;

  function validate(headers: IncomingHttpHeaders, preflight = false): 401 | 403 | undefined {
    const host = typeof headers.host === "string" && authority(headers.host);
    if (!host) return 403;
    const local = loopback.has(host.hostname);
    if (!local && !extraHosts.some(item => item.hostname === host.hostname && (!item.port || item.port === (host.port || "80")))) return 403;
    if (headers.origin !== undefined) {
      const value = typeof headers.origin === "string" && origin(headers.origin);
      if (!value || (!local && value.protocol !== "https:") ||
        (new URL(`${value.protocol}//${headers.host}`).host !== value.host && !extraOrigins.has(value.origin))) return 403;
    }
    if (!preflight && expected && (typeof headers.authorization !== "string" || !timingSafeEqual(expected, hash(headers.authorization)))) return 401;
  }

  return { validate };
}

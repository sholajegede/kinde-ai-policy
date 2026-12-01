import { EntitlementsError } from "./errors-kinde.js";

export interface KindeManagementOptions {
  /** Your Kinde domain, for example `https://yourbusiness.kinde.com`. */
  issuer: string;
  /** An M2M app authorized for the Kinde Management API. */
  clientId: string;
  clientSecret: string;
  /** Defaults to `<issuer>/api`. */
  audience?: string;
  fetch?: typeof fetch;
}

export interface KindeManagementClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

/** Calls Kinde's Management API with an M2M token from the client credentials grant, reused until it expires. */
export function kindeManagementClient(options: KindeManagementOptions): KindeManagementClient {
  const issuer = options.issuer.replace(/\/+$/, "");
  const audience = options.audience ?? `${issuer}/api`;
  const doFetch = options.fetch ?? fetch;
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const res = await doFetch(`${issuer}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: options.clientId, client_secret: options.clientSecret, audience }),
    });
    if (!res.ok) throw new EntitlementsError(`Kinde refused the M2M token for the Management API (${res.status}).`, res.status);
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new EntitlementsError("Kinde sent no access token for the Management API.");
    const lifetime = typeof body.expires_in === "number" ? body.expires_in : 3600;
    cached = { token: body.access_token, expiresAt: Date.now() + Math.max(0, lifetime - 60) * 1000 };
    return body.access_token;
  }

  async function token(): Promise<string> {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    pending ??= fetchToken().finally(() => (pending = null));
    return pending;
  }

  async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await doFetch(`${issuer}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${await token()}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      // A rejected token is fetched again once. Anything else is returned to the caller as it is.
      if (res.status === 401 && attempt === 0) {
        cached = null;
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const scope = res.status === 403 ? ` ${text.includes("SCOPE_MISSING") ? text.slice(0, 300) : "Check the M2M app's Management API scopes."}` : text ? ` ${text.slice(0, 300)}` : "";
        throw new EntitlementsError(`Kinde's Management API answered ${res.status} for ${method} ${path.split("?")[0]}.${scope}`, res.status);
      }
      return (await res.json()) as T;
    }
    throw new EntitlementsError("Kinde's Management API refused a fresh M2M token.", 401);
  }

  return { get: (path) => request("GET", path), post: (path, body) => request("POST", path, body) };
}

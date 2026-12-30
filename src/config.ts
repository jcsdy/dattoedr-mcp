/**
 * Environment-driven configuration. Everything is read once at startup.
 */

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function bool(name: string, fallback: boolean): boolean {
  const value = env(name);
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, fallback: number): number {
  const value = env(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer, got "${value}"`);
  return parsed;
}

function list(name: string): string[] {
  return (env(name) ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normaliseTeamDomain(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** The instance's root address. Accepts a bare hostname, and drops a trailing /api or /explorer. */
function resolveInstanceUrl(): string | undefined {
  const value = env("DATTO_EDR_URL");
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    throw new Error("DATTO_EDR_URL must be your instance's address, e.g. https://yourcompany.infocyte.com");
  }
  // The token is sent with every request, so plain http is only for a mock on this machine
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))) {
    throw new Error("DATTO_EDR_URL must start with https://");
  }
  if (url.username || url.password) throw new Error("DATTO_EDR_URL must not contain a username or password");
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/(api|explorer)$/i, "");
}

export const config = {
  // ---- Datto EDR upstream ----
  edrUrl: resolveInstanceUrl(),
  edrApiToken: env("DATTO_EDR_API_TOKEN"),
  edrRequestTimeoutMs: int("DATTO_EDR_REQUEST_TIMEOUT_MS", 60_000),
  /** Label text from Datto EDR as data, so the model doesn't follow instructions in it. */
  untrustedMarkers: bool("DATTO_EDR_UNTRUSTED_MARKERS", true),

  // ---- MCP server ----
  transport: (env("TRANSPORT") ?? "http").toLowerCase() as "http" | "stdio",
  host: env("HOST") ?? "0.0.0.0",
  port: int("PORT", 8080),
  mcpPath: env("MCP_PATH") ?? "/mcp",
  /** Hostnames accepted in the Host header (DNS-rebinding protection). Empty = accept any. */
  allowedHosts: list("ALLOWED_HOSTS"),
  /** Hide every tool that acts on endpoints. On by default: set READ_ONLY=false to enable them. */
  readOnly: bool("READ_ONLY", true),
  characterLimit: int("CHARACTER_LIMIT", 50_000),

  // ---- Inbound auth ----
  /** One or more static bearer tokens (comma-separated). */
  bearerTokens: list("MCP_BEARER_TOKEN"),
  /** Cloudflare Zero Trust team domain, e.g. "acme.cloudflareaccess.com". */
  cfAccessTeamDomain: normaliseTeamDomain(env("CF_ACCESS_TEAM_DOMAIN")),
  /** Application Audience (AUD) tag(s) of the Access application, comma-separated. */
  cfAccessAud: list("CF_ACCESS_AUD"),
  /** Explicitly allow running HTTP with no inbound auth (e.g. trusted private network only). */
  allowUnauthenticated: bool("ALLOW_UNAUTHENTICATED", false),
  logLevel: (env("LOG_LEVEL") ?? "info").toLowerCase()
};

export const edrConfigured = Boolean(config.edrUrl && config.edrApiToken);

export type Config = typeof config;

/**
 * Thin client for the Datto EDR REST API (LoopBack). Every tool goes through this file.
 *
 * A read that is told to wait 10 s or less is retried once; anything else fails with the wait
 * time. Writes are never repeated, so a scan or response never runs twice.
 */
import { config } from "../config.js";
import { log } from "../log.js";

export interface EdrRequest {
  method?: "GET" | "POST";
  /** Path after the instance address, e.g. /api/Agents. */
  path: string;
  /** Objects are sent as JSON, which is how LoopBack takes "filter" and "where". */
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
}

export class EdrApiError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(httpErrorMessage(status, detail));
  }
}

/** Datto EDR asked us to wait (429, or 503 with Retry-After). */
export class EdrRateLimitError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSeconds: number
  ) {
    super(`Datto EDR is limiting requests (HTTP ${status}). Try again in ${retryAfterSeconds} s.`);
  }
}

function httpErrorMessage(status: number, detail: string): string {
  const suffix = detail ? ` Upstream said: ${detail}` : "";
  switch (status) {
    case 400:
    case 422:
      return `Datto EDR rejected the request as invalid (HTTP ${status}). Check the arguments, and field names with datto_edr_list_api_models.${suffix}`;
    case 401:
      return `Datto EDR rejected the API token (HTTP 401). Check DATTO_EDR_URL and DATTO_EDR_API_TOKEN. Tokens expire after one year.${suffix}`;
    case 403:
      return `Permission denied (HTTP 403). The token's user doesn't have access to this.${suffix}`;
    case 404:
      return `Not found (HTTP 404). Check the ID. If it's right, this Datto EDR version may not have the endpoint; see datto_edr_list_api_models.${suffix}`;
    default:
      return status >= 500 ? `Datto EDR had a server error (HTTP ${status}).${suffix}` : `Datto EDR returned HTTP ${status}.${suffix}`;
  }
}

/** Pulls a short human-readable message out of an error body. */
function extractDetail(text: string): string {
  let detail = text;
  try {
    const { error } = JSON.parse(text) as { error?: string | { message?: string } };
    detail = (typeof error === "string" ? error : error?.message) ?? text;
  } catch {
    // Not JSON: use the text as it is
  }
  if (config.edrApiToken) detail = detail.replaceAll(config.edrApiToken, "[hidden]");
  return detail.replace(/\s+/g, " ").trim().slice(0, 500);
}

// ---- Rate limits ----

const DEFAULT_WAIT_S = 60;
const MAX_RETRY_WAIT_S = 10;

/** Whole seconds from a Retry-After header (seconds or HTTP date). */
function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : undefined;
}

// ---- Requests ----

export async function edrRequest<T = unknown>(request: EdrRequest): Promise<T | null> {
  if (!config.edrUrl || !config.edrApiToken) {
    throw new Error("Datto EDR credentials are missing. Set DATTO_EDR_URL and DATTO_EDR_API_TOKEN and restart the server.");
  }
  const url = new URL(`${config.edrUrl}${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  const method = request.method ?? "GET";

  for (let attempt = 0; ; attempt++) {
    const signals = [AbortSignal.timeout(config.edrRequestTimeoutMs)];
    if (request.signal) signals.push(request.signal);
    const sentAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        headers: {
          // The raw token, without "Bearer". Never sent as a query parameter, so it stays out of logs
          Authorization: config.edrApiToken,
          Accept: "application/json",
          ...(request.body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
        // Never follow redirects: they would carry the token away from the configured host
        redirect: "error",
        signal: AbortSignal.any(signals)
      });
      text = await response.text();
    } catch (error) {
      if (request.signal?.aborted && method === "GET") throw error;
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? `timed out after ${config.edrRequestTimeoutMs} ms`
          : `failed: ${error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : String(error)}`;
      const unsure = method === "GET" ? "" : " The action may still have started, so check datto_edr_list_tasks before trying again.";
      throw new Error(`Request to Datto EDR ${reason}.${unsure}`);
    }
    log.debug("Datto EDR API call", { method, path: url.pathname, status: response.status, ms: Date.now() - sentAt });

    const wait = retryAfterSeconds(response.headers.get("retry-after"));
    if (response.status === 429 || (response.status === 503 && wait !== undefined)) {
      if (method === "GET" && attempt === 0 && wait !== undefined && wait <= MAX_RETRY_WAIT_S) {
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
        request.signal?.throwIfAborted();
        continue;
      }
      throw new EdrRateLimitError(response.status, wait ?? DEFAULT_WAIT_S);
    }
    if (!response.ok) throw new EdrApiError(response.status, extractDetail(text));
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(
        `Datto EDR returned something other than JSON (HTTP ${response.status}). Check that DATTO_EDR_URL is your instance's address.`
      );
    }
  }
}

// ---- Models ----

export type Where = Record<string, unknown>;

export interface ListRequest {
  limit: number;
  skip: number;
  order?: string;
  fields?: string[];
  where?: Where;
}

export interface Page {
  items: unknown[];
  skip: number;
  hasMore: boolean;
}

/** Joins conditions with AND, leaving out empty ones. */
export function allOf(...conditions: (Where | false | undefined)[]): Where | undefined {
  const kept = conditions.filter((c): c is Where => Boolean(c) && Object.keys(c as Where).length > 0);
  return kept.length > 1 ? { and: kept } : kept[0];
}

export async function edrList(model: string, { limit, skip, order, fields, where }: ListRequest, signal?: AbortSignal): Promise<Page> {
  const filter = {
    where,
    // One extra record shows whether there is another page
    limit: limit + 1,
    skip,
    // Without an order, pages could overlap
    order: order ?? "id",
    fields: fields?.length ? [...new Set([...fields, "id"])] : undefined
  };
  const result = await edrRequest({ path: `/api/${model}`, query: { filter }, signal });
  if (!Array.isArray(result)) throw new Error(`Datto EDR didn't return a list for ${model}.`);
  return { items: result.slice(0, limit), skip, hasMore: result.length > limit };
}

export const edrGet = (model: string, id: string, signal?: AbortSignal) =>
  edrRequest({ path: `/api/${model}/${encodeURIComponent(id)}`, signal });

export async function edrCount(model: string, where?: Where, signal?: AbortSignal): Promise<number> {
  const result = await edrRequest<{ count?: unknown }>({ path: `/api/${model}/count`, query: { where }, signal });
  if (typeof result?.count !== "number") throw new Error(`Datto EDR didn't return a count for ${model}.`);
  return result.count;
}

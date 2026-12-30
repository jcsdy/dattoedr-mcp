/**
 * Shared helpers for tool registration: schemas, result formatting, read-only gating.
 */
import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "../config.js";
import { edrGet, EdrRateLimitError, type Page, type Where } from "../edr/client.js";
import { log } from "../log.js";
import { assertSafeQuery, hideSecrets } from "../secrets.js";
import { markUntrusted } from "../untrustedContent.js";

// ---- Shared argument schemas ----

/** Datto EDR IDs are GUIDs, numbers or hashes, so nothing else can reach a request path. */
export const idArg = (what: string) => z.string().trim().regex(/^[A-Za-z0-9-]+$/, "must be a Datto EDR ID").describe(what);
export const text = (what: string) => z.string().trim().min(1).describe(what);

export const whereArg = z
  .record(z.string(), z.unknown())
  .superRefine((where, ctx) => {
    try {
      assertSafeQuery(where);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  })
  .optional()
  .describe(
    'Extra conditions as a LoopBack where filter, e.g. {"hostname":{"like":"%SQL%"}}. Operators: neq, gt, gte, lt, lte, between, inq, nin, like, nlike, ilike, nilike, and, or. Field names come from datto_edr_list_api_models.'
  );

export const listArgs = {
  limit: z.number().int().min(1).max(500).default(50).describe("Results per page"),
  skip: z.number().int().min(0).default(0).describe("Results to skip. For the next page, add the number returned so far."),
  order: z
    .string()
    .regex(/^\w+( (ASC|DESC))?$/i, 'must be a field name, optionally followed by " ASC" or " DESC"')
    .optional()
    .describe('Field to sort by, e.g. "createdOn DESC"'),
  fields: z.array(z.string().regex(/^\w+$/)).optional().describe("Return only these fields, to keep results small"),
  where: whereArg
};

export const timeArg = (what: string) =>
  z
    .string()
    .refine(value => !Number.isNaN(Date.parse(value)), "must be an ISO date or date and time")
    .optional()
    .describe(`${what}. ISO date or date and time, UTC unless it has an offset.`);

/** Condition for a time field between two optional ends. */
export function between(field: string, from?: string, to?: string): Where | undefined {
  if (!from && !to) return undefined;
  const iso = (value: string) => new Date(value).toISOString();
  return { [field]: { ...(from ? { gte: iso(from) } : {}), ...(to ? { lte: iso(to) } : {}) } };
}

// ---- Result formatting ----

type JsonValue = unknown;

/** Finds the largest array in the value (top level, or one level down), to trim when over the limit. */
function largestArray(value: JsonValue): { holder: Record<string, unknown> | null; key: string | null; array: unknown[] } | null {
  if (Array.isArray(value)) return { holder: null, key: null, array: value };
  if (!value || typeof value !== "object") return null;
  let best: { holder: Record<string, unknown>; key: string; array: unknown[] } | null = null;
  const visit = (obj: Record<string, unknown>) => {
    for (const [key, child] of Object.entries(obj)) {
      if (Array.isArray(child) && (!best || child.length > best.array.length)) best = { holder: obj, key, array: child };
    }
  };
  visit(value as Record<string, unknown>);
  if (!best) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      if (child && typeof child === "object" && !Array.isArray(child)) visit(child as Record<string, unknown>);
    }
  }
  return best;
}

/**
 * Serialises API data as JSON text, staying under CHARACTER_LIMIT by returning fewer list
 * items (never by cutting JSON mid-way, unless a single item is itself too large).
 */
export function jsonText(data: JsonValue): string {
  const limit = config.characterLimit;
  let text = JSON.stringify(data ?? null);

  if (text.length > limit) {
    const copy = structuredClone(data);
    const target = largestArray(copy);
    if (target && target.array.length > 1) {
      const total = target.array.length;
      let keep = total;
      const render = (n: number) => {
        const sliced = target.array.slice(0, n);
        let shaped: JsonValue;
        if (target.holder && target.key) {
          target.holder[target.key] = sliced;
          shaped = copy;
        } else {
          shaped = sliced;
        }
        // Keep a list's paging right, so the next page starts after the items shown
        if (target.holder && "returned" in target.holder) Object.assign(target.holder, { returned: n, hasMore: true });
        return JSON.stringify({
          _truncated: `Response too large: showing the first ${n} of ${total} items in "${target.key ?? "result"}". Pass "fields" to make items smaller, or use skip or narrower filters to see the rest.`,
          data: shaped
        });
      };
      do {
        keep = Math.max(1, Math.floor(keep / 2));
        text = render(keep);
      } while (keep > 1 && text.length > limit);
    }
    if (text.length > limit) {
      text = `${text.slice(0, limit)}\n…[output cut at ${limit} characters; request less data]`;
    }
  }

  return text;
}

/** Drops null and empty-string fields. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([k, v]) => [k, compact(v)])
  ) as T;
}

/** Standard shape for list tools. */
export const listResult = (key: string, page: Page) => ({
  returned: page.items.length,
  skip: page.skip,
  hasMore: page.hasMore,
  [key]: page.items
});

// ---- Registration ----

export interface ToolSpec<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
  /** Write tools are hidden when READ_ONLY=true. */
  write?: boolean;
  /** Set when the result only describes the API or this server, so it isn't marked as data. */
  trusted?: boolean;
}

export const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** Starts something on a live endpoint. */
export const ACT: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Registers a tool whose handler returns API data. Failures become tool errors the model can read. */
export function defineTool<S extends z.ZodObject>(
  server: McpServer,
  name: string,
  spec: ToolSpec<S>,
  run: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
): void {
  if (spec.write && config.readOnly) return;
  const register = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: z.infer<S>, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<CallToolResult>
  ) => unknown;

  register(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: { title: spec.title, ...spec.annotations }
    },
    async (args, ctx) => {
      try {
        const result = await run(args, ctx.mcpReq.signal);
        const body = jsonText(compact(spec.trusted ? result : hideSecrets(result)));
        return { content: [{ type: "text", text: spec.trusted ? body : markUntrusted(body) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn("Tool call failed", { tool: name, error: message });
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
          ...(error instanceof EdrRateLimitError
            ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: error.retryAfterSeconds } }
            : {})
        };
      }
    }
  );
}

/** Registers a tool that gets one record by its ID. */
export function defineGetTool(
  server: McpServer,
  name: string,
  spec: { title: string; description: string; id: string },
  model: string | ((signal: AbortSignal) => Promise<string>)
): void {
  defineTool(
    server,
    name,
    { title: spec.title, description: spec.description, inputSchema: z.strictObject({ id: idArg(spec.id) }), annotations: READ },
    async ({ id }, signal) => edrGet(typeof model === "string" ? model : await model(signal), id, signal)
  );
}

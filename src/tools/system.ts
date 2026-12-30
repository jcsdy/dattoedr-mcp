import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "../config.js";
import { getCatalog, modelOf } from "../edr/catalog.js";
import { allOf, edrCount, edrList, edrRequest } from "../edr/client.js";
import { assertSafeQuery, SECRET_MODEL } from "../secrets.js";
import { defineTool, idArg, listArgs, listResult, READ, text } from "./common.js";

export function registerSystemTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_check_connection",
    {
      title: "Check Datto EDR Connection",
      description:
        "Check that the server can sign in to Datto EDR with its API token, and report whether write tools are turned on. Use this first when other tools fail with auth errors.",
      inputSchema: z.strictObject({}),
      annotations: READ,
      trusted: true
    },
    async (_args, signal) => {
      const version = await edrRequest({ path: "/api/Version", signal });
      // The version may be readable without a token, so also read something that isn't
      const agents = await edrCount("Agents", undefined, signal);
      return { ok: true, instance: config.edrUrl, version, agents, readOnly: config.readOnly };
    }
  );

  defineTool(
    server,
    "datto_edr_list_api_models",
    {
      title: "List API Models",
      description:
        'List the record types (models) this Datto EDR instance has, or pass "model" to see one model\'s fields and paths. Use it to find field names for "where" and "fields".',
      inputSchema: z.strictObject({ model: text('Model name, e.g. "Agents" or "Alerts". Omit to list them all.').optional() }),
      annotations: READ,
      trusted: true
    },
    async ({ model }, signal) => {
      const catalog = await getCatalog(signal);
      if (!model) return { count: catalog.models.length, models: catalog.models };
      const wanted = model.toLowerCase();
      const singular = wanted.replace(/ies$/, "y").replace(/s$/, "");
      const definition = [wanted, singular, `${wanted}s`]
        .map(name => Object.keys(catalog.definitions).find(key => key.toLowerCase() === name))
        .find(Boolean);
      const paths = Object.fromEntries(Object.entries(catalog.paths).filter(([path]) => modelOf(path).toLowerCase() === wanted));
      if (!definition && Object.keys(paths).length === 0) {
        throw new Error(`There is no model called ${model}. Call this tool without "model" to list them.`);
      }
      const properties = definition ? (catalog.definitions[definition].properties ?? {}) : {};
      return {
        model,
        fields: Object.fromEntries(Object.entries(properties).map(([name, p]) => [name, p.format ?? p.type ?? "unknown"])),
        paths
      };
    }
  );

  defineTool(
    server,
    "datto_edr_raw_request",
    {
      title: "Raw Read Request",
      description:
        'Read any other Datto EDR endpoint (GET only). Prefer the other tools where one fits. Models that hold credentials or tokens are refused. Example: {"path":"ApplicationAdvisories","query":{"filter":{"where":{"cveId":"CVE-2024-1234"},"limit":50}}}.',
      inputSchema: z.strictObject({
        path: z
          .string()
          .trim()
          .regex(/^\w+(\/[\w-]+)*$/, 'must be a path such as "Agents" or "Agents/count", without /api and without a query string')
          .refine(path => !SECRET_MODEL.test(path), "this model holds credentials or tokens, so it can't be read")
          .describe('Path after /api/, e.g. "Cves/CVE-2024-1234"'),
        query: z
          .strictObject({
            filter: z
              .looseObject({ limit: z.number().int().min(1).max(1000).optional() })
              .optional()
              .describe("LoopBack filter: where, limit, skip, order and fields"),
            where: z.record(z.string(), z.unknown()).optional().describe('Only for paths ending in "/count"')
          })
          .optional()
      }),
      annotations: READ
    },
    async ({ path, query }, signal) => {
      assertSafeQuery(query);
      const isList = !path.includes("/");
      return edrRequest({
        path: `/api/${path}`,
        query: isList ? { ...query, filter: { limit: 50, ...query?.filter } } : query,
        signal
      });
    }
  );

  defineTool(
    server,
    "datto_edr_list_audit_log",
    {
      title: "List Audit Log",
      description: "List what users did in Datto EDR, from the audit log. Returns { returned, skip, hasMore, activities }.",
      inputSchema: z.strictObject({ user_id: idArg("Only activity by this user ID").optional(), ...listArgs }),
      annotations: READ
    },
    async ({ user_id, where, ...list }, signal) =>
      listResult("activities", await edrList("useractivities", { ...list, where: allOf(user_id !== undefined && { userId: user_id }, where) }, signal))
  );
}

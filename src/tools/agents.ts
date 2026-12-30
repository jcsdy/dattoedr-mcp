import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { allOf, edrCount, edrList, type Where } from "../edr/client.js";
import { between, defineGetTool, defineTool, listArgs, listResult, READ, text, timeArg, whereArg } from "./common.js";

const filterArgs = {
  hostname: text("Exact hostname").optional(),
  hostname_contains: text("Part of the hostname, ignoring case").optional(),
  ip: text("Exact IP address").optional(),
  active: z.boolean().optional().describe("true for agents that are online, false for offline"),
  authorized: z.boolean().optional().describe("true for approved agents, false for ones waiting for approval"),
  last_seen_after: timeArg("Only agents that last checked in at or after this time"),
  last_seen_before: timeArg("Only agents that last checked in at or before this time, to find stale ones")
};

interface AgentFilter {
  hostname?: string;
  hostname_contains?: string;
  ip?: string;
  active?: boolean;
  authorized?: boolean;
  last_seen_after?: string;
  last_seen_before?: string;
  where?: Where;
}

const conditions = (args: AgentFilter) =>
  allOf(
    args.hostname !== undefined && { hostname: args.hostname },
    // % and _ are wildcards, so they are escaped
    args.hostname_contains !== undefined && { hostname: { ilike: `%${args.hostname_contains.replace(/[\\%_]/g, "\\$&")}%` } },
    args.ip !== undefined && { ipstring: args.ip },
    args.active !== undefined && { active: args.active },
    args.authorized !== undefined && { authorized: args.authorized },
    between("heartbeat", args.last_seen_after, args.last_seen_before),
    args.where
  );

export function registerAgentTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_list_agents",
    {
      title: "List Agents",
      description: "List or search agents, the endpoints Datto EDR is installed on. Returns { returned, skip, hasMore, agents }.",
      inputSchema: z.strictObject({ ...filterArgs, ...listArgs }),
      annotations: READ
    },
    async (args, signal) => {
      const { limit, skip, order, fields } = args;
      return listResult("agents", await edrList("Agents", { limit, skip, order, fields, where: conditions(args) }, signal));
    }
  );

  defineGetTool(
    server,
    "datto_edr_get_agent",
    { title: "Get Agent", description: "Get one agent by its ID.", id: "Agent ID (from datto_edr_list_agents)" },
    "Agents"
  );

  defineTool(
    server,
    "datto_edr_count_agents",
    {
      title: "Count Agents",
      description: "Count agents, with the same filters as datto_edr_list_agents, e.g. to see how many are offline.",
      inputSchema: z.strictObject({ ...filterArgs, where: whereArg }),
      annotations: READ
    },
    async (args, signal) => ({ count: await edrCount("Agents", conditions(args), signal) })
  );
}

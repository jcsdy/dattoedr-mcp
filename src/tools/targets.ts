import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { allOf, edrList } from "../edr/client.js";
import { defineGetTool, defineTool, idArg, listArgs, listResult, READ, text } from "./common.js";

export function registerTargetTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_list_target_groups",
    {
      title: "List Target Groups",
      description:
        "List target groups, the sets of hosts that scans and responses run against. Each group's id is the target_group_id other tools take. Returns { returned, skip, hasMore, targetGroups }.",
      inputSchema: z.strictObject({ name: text("Exact target group name").optional(), ...listArgs }),
      annotations: READ
    },
    async ({ name, where, ...list }, signal) =>
      listResult("targetGroups", await edrList("targets", { ...list, where: allOf(name !== undefined && { name }, where) }, signal))
  );

  defineGetTool(
    server,
    "datto_edr_get_target_group",
    { title: "Get Target Group", description: "Get one target group by its ID.", id: "Target group ID (from datto_edr_list_target_groups)" },
    "targets"
  );

  defineTool(
    server,
    "datto_edr_list_addresses",
    {
      title: "List Addresses",
      description:
        "List the host addresses found in target groups, whether each could be reached, and the agent it belongs to. Returns { returned, skip, hasMore, addresses }.",
      inputSchema: z.strictObject({
        target_group_id: idArg("Only addresses in this target group").optional(),
        hostname: text("Exact hostname").optional(),
        ip: text("Exact IP address").optional(),
        accessible: z.boolean().optional().describe("Only addresses that could (true) or couldn't (false) be reached"),
        ...listArgs
      }),
      annotations: READ
    },
    async ({ target_group_id, hostname, ip, accessible, where, ...list }, signal) => {
      const conditions = allOf(
        target_group_id !== undefined && { targetId: target_group_id },
        hostname !== undefined && { hostname },
        ip !== undefined && { ipstring: ip },
        accessible !== undefined && { accessible },
        where
      );
      return listResult("addresses", await edrList("Addresses", { ...list, where: conditions }, signal));
    }
  );
}

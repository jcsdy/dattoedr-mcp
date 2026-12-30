import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { allOf, edrList } from "../edr/client.js";
import { defineGetTool, defineTool, listArgs, listResult, READ, text } from "./common.js";

export function registerRuleTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_list_rules",
    {
      title: "List Rules",
      description: "List detection rules. Returns { returned, skip, hasMore, rules }.",
      inputSchema: z.strictObject({ name: text("Exact rule name").optional(), ...listArgs }),
      annotations: READ
    },
    async ({ name, where, ...list }, signal) =>
      listResult("rules", await edrList("rules", { ...list, where: allOf(name !== undefined && { name }, where) }, signal))
  );

  defineGetTool(
    server,
    "datto_edr_get_rule",
    { title: "Get Rule", description: "Get one detection rule by its ID.", id: "Rule ID (from datto_edr_list_rules)" },
    "rules"
  );

  defineTool(
    server,
    "datto_edr_list_extensions",
    {
      title: "List Extensions",
      description:
        'List extensions: scripts that collect data from endpoints or act on them, such as "Host Isolation". Returns { returned, skip, hasMore, extensions }.',
      inputSchema: z.strictObject({ name: text("Exact extension name").optional(), ...listArgs }),
      annotations: READ
    },
    async ({ name, where, ...list }, signal) =>
      listResult("extensions", await edrList("extensions", { ...list, where: allOf(name !== undefined && { name }, where) }, signal))
  );

  defineGetTool(
    server,
    "datto_edr_get_extension",
    { title: "Get Extension", description: "Get one extension by its ID.", id: "Extension ID (from datto_edr_list_extensions)" },
    "extensions"
  );

  defineTool(
    server,
    "datto_edr_list_action_types",
    {
      title: "List Action Types",
      description: "List the types of action this Datto EDR instance supports. Returns { returned, skip, hasMore, actionTypes }.",
      inputSchema: z.strictObject(listArgs),
      annotations: READ
    },
    async (list, signal) => listResult("actionTypes", await edrList("ActionTypes", list, signal))
  );
}

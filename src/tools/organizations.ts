/**
 * Organizations, locations and integrations. Datto doesn't document these endpoints, so their
 * names are looked up in the instance's own API description.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { resolveModel } from "../edr/catalog.js";
import { edrList } from "../edr/client.js";
import { defineGetTool, defineTool, listArgs, listResult, READ } from "./common.js";

function defineListTool(server: McpServer, name: string, title: string, description: string, key: string, model: string): void {
  defineTool(
    server,
    name,
    {
      title,
      description: `${description} Returns { returned, skip, hasMore, ${key} }.`,
      inputSchema: z.strictObject(listArgs),
      annotations: READ
    },
    async (list, signal) => listResult(key, await edrList(await resolveModel(model, signal), list, signal))
  );
}

export function registerOrganizationTools(server: McpServer): void {
  defineListTool(
    server,
    "datto_edr_list_organizations",
    "List Organizations",
    "List organizations (usually one per customer).",
    "organizations",
    "organization"
  );
  defineGetTool(
    server,
    "datto_edr_get_organization",
    { title: "Get Organization", description: "Get one organization by its ID.", id: "Organization ID (from datto_edr_list_organizations)" },
    signal => resolveModel("organization", signal)
  );
  defineListTool(
    server,
    "datto_edr_list_locations",
    "List Locations",
    'List locations, the sites within organizations. Filter by organization with "where".',
    "locations",
    "location"
  );
  defineGetTool(
    server,
    "datto_edr_get_location",
    { title: "Get Location", description: "Get one location by its ID.", id: "Location ID (from datto_edr_list_locations)" },
    signal => resolveModel("location", signal)
  );
  defineListTool(
    server,
    "datto_edr_list_integrations",
    "List Integrations",
    "List the integrations set up in Datto EDR, such as RMM and PSA. Their keys and passwords are hidden.",
    "integrations",
    "integration"
  );
}

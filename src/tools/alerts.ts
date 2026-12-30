import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { allOf, edrCount, edrGet, edrList, type Where } from "../edr/client.js";
import { between, defineTool, idArg, listArgs, listResult, READ, timeArg, whereArg } from "./common.js";

const olderArg = z
  .boolean()
  .default(false)
  .describe("Look in the alert archive, where Datto EDR keeps alerts older than 30 days, instead of the current alerts");

const filterArgs = {
  created_after: timeArg("Only alerts created at or after this time"),
  created_before: timeArg("Only alerts created at or before this time"),
  include_archived: z.boolean().default(false).describe("Include alerts someone has archived"),
  older_than_30_days: olderArg
};

interface AlertFilter {
  created_after?: string;
  created_before?: string;
  include_archived: boolean;
  older_than_30_days: boolean;
  where?: Where;
}

const model = (older: boolean) => (older ? "Alertsarchive" : "Alerts");

const conditions = (args: AlertFilter) =>
  allOf(
    between("createdOn", args.created_after, args.created_before),
    !args.include_archived && !args.older_than_30_days && { archived: false },
    args.where
  );

export function registerAlertTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_list_alerts",
    {
      title: "List Alerts",
      description:
        'List alerts, newest first. Filter by severity, host or anything else with "where", e.g. {"severity":"High"}. Returns { returned, skip, hasMore, alerts }.',
      inputSchema: z.strictObject({ ...filterArgs, ...listArgs }),
      annotations: READ
    },
    async (args, signal) => {
      const { limit, skip, order = "createdOn DESC", fields } = args;
      return listResult("alerts", await edrList(model(args.older_than_30_days), { limit, skip, order, fields, where: conditions(args) }, signal));
    }
  );

  defineTool(
    server,
    "datto_edr_get_alert",
    {
      title: "Get Alert",
      description: "Get one alert by its ID.",
      inputSchema: z.strictObject({ id: idArg("Alert ID (from datto_edr_list_alerts)"), older_than_30_days: olderArg }),
      annotations: READ
    },
    async ({ id, older_than_30_days }, signal) => edrGet(model(older_than_30_days), id, signal)
  );

  defineTool(
    server,
    "datto_edr_count_alerts",
    {
      title: "Count Alerts",
      description: "Count alerts, with the same filters as datto_edr_list_alerts.",
      inputSchema: z.strictObject({ ...filterArgs, where: whereArg }),
      annotations: READ
    },
    async (args, signal) => ({ count: await edrCount(model(args.older_than_30_days), conditions(args), signal) })
  );

  defineTool(
    server,
    "datto_edr_list_alert_details",
    {
      title: "List Alert Details",
      description:
        'List alerts joined with details of their host, file and rule. Records are large, so narrow them with "where" and "fields". Returns { returned, skip, hasMore, alertDetails }.',
      inputSchema: z.strictObject(listArgs),
      annotations: READ
    },
    async (list, signal) => listResult("alertDetails", await edrList("AlertDetails", list, signal))
  );
}

/**
 * Scans and tasks, plus the tools that act on endpoints.
 *
 * Datto EDR has one endpoint for both: POST targets/scan runs a scan, or, with every collection
 * turned off and an extension attached, a response such as Host Isolation.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { allOf, edrGet, edrList, edrRequest } from "../edr/client.js";
import { ACT, defineGetTool, defineTool, idArg, listArgs, listResult, READ, text } from "./common.js";

const COLLECTIONS = [
  "process",
  "module",
  "driver",
  "memory",
  "account",
  "artifact",
  "autostart",
  "application",
  "installed",
  "hook",
  "network",
  "events"
] as const;

/** Datto's own defaults: everything except the two slow ones. */
const DEFAULT_COLLECTIONS = COLLECTIONS.filter(name => name !== "installed" && name !== "hook");

interface Extension {
  id: string;
  name?: string;
}

interface Agent {
  id: string;
  hostname?: string;
  ipstring?: string;
  active?: boolean;
}

const hostArgs = {
  target: text("Hostname or IP address of the host, exactly as Datto EDR shows it"),
  target_group_id: idArg("ID of the target group the host is in (from datto_edr_list_target_groups)")
};
const confirmArg = z
  .boolean()
  .default(false)
  .describe("Leave false to get a preview without doing anything. Set to true only after the user has agreed to the preview.");

const collections = (enabled: readonly string[]) => Object.fromEntries(COLLECTIONS.map(name => [name, enabled.includes(name)]));

/** Extension names aren't unique, so more than one match is refused rather than guessed at. */
async function findExtension(ref: { id?: string; name?: string }, signal: AbortSignal): Promise<Extension> {
  if (ref.id) {
    const extension = (await edrGet("extensions", ref.id, signal)) as Extension | null;
    if (!extension?.id) throw new Error(`There is no extension with ID ${ref.id}.`);
    return extension;
  }
  const { items } = await edrList("extensions", { limit: 10, skip: 0, where: { name: ref.name } }, signal);
  const matches = items as Extension[];
  if (matches.length === 0) {
    throw new Error(`Datto EDR has no extension called "${ref.name}". See datto_edr_list_extensions for the ones it has.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Datto EDR has more than one extension called "${ref.name}" (IDs ${matches.map(e => e.id).join(", ")}). ` +
        "Ask the user which to use, then pass it to datto_edr_run_response as extension_id."
    );
  }
  return matches[0];
}

/**
 * Datto EDR picks the host by name or IP address, and customers can share both (two PCs called
 * RECEPTION, or two on 192.168.1.10). A response must not hit the wrong one.
 */
async function findAgent(target: string, signal: AbortSignal): Promise<Agent | undefined> {
  const { items } = await edrList("Agents", { limit: 10, skip: 0, where: { or: [{ hostname: target }, { ipstring: target }] } }, signal);
  const agents = items as Agent[];
  if (agents.length > 1) {
    throw new Error(
      `${agents.length} agents match "${target}" (IDs ${agents.map(a => a.id).join(", ")}), so this could act on the wrong host. ` +
        "Nothing was done. Try the other of its hostname or IP address, or do this in Datto EDR."
    );
  }
  return agents[0];
}

async function start(action: string, target: string, targetGroupId: string, options: unknown, signal: AbortSignal) {
  const result = await edrRequest<{ scanTaskId?: string }>({
    method: "POST",
    path: "/api/targets/scan",
    body: { target, targetGroup: { id: targetGroupId }, options },
    signal
  });
  return {
    started: true,
    action,
    target,
    taskId: result?.scanTaskId,
    next: "This has only started. Follow it with datto_edr_get_task."
  };
}

interface ResponseArgs {
  target: string;
  target_group_id: string;
  confirm: boolean;
}

async function runResponse(
  { target, target_group_id, confirm }: ResponseArgs,
  ref: { id?: string; name?: string },
  args: Record<string, unknown>,
  signal: AbortSignal
) {
  const extension = await findExtension(ref, signal);
  const agent = await findAgent(target, signal);
  const action = `Run "${extension.name ?? extension.id}"`;
  if (!confirm) {
    return {
      started: false,
      preview: `${action} on ${target}. Nothing has been done yet.`,
      extension: { id: extension.id, name: extension.name },
      arguments: args,
      agent: agent
        ? { id: agent.id, hostname: agent.hostname, ip: agent.ipstring, online: agent.active }
        : `No agent matches "${target}" exactly, so this will probably fail. Check it with datto_edr_list_agents.`,
      next: "Show this to the user. If they agree, call again with confirm: true."
    };
  }
  const options = { ...collections([]), extensions: [{ id: extension.id, args, order: 0 }] };
  return start(action, target, target_group_id, options, signal);
}

export function registerScanTools(server: McpServer): void {
  defineTool(
    server,
    "datto_edr_list_scans",
    {
      title: "List Scans",
      description: "List scans, for one target group or all. Returns { returned, skip, hasMore, scans }.",
      inputSchema: z.strictObject({ target_group_id: idArg("Only scans of this target group").optional(), ...listArgs }),
      annotations: READ
    },
    async ({ target_group_id, where, ...list }, signal) =>
      listResult(
        "scans",
        await edrList("scans", { ...list, where: allOf(target_group_id !== undefined && { targetId: target_group_id }, where) }, signal)
      )
  );

  defineGetTool(
    server,
    "datto_edr_get_scan",
    { title: "Get Scan", description: "Get one scan by its ID.", id: "Scan ID (from datto_edr_list_scans)" },
    "scans"
  );

  defineTool(
    server,
    "datto_edr_list_tasks",
    {
      title: "List Tasks",
      description: "List tasks (scans and responses that are running or have finished), newest first. Returns { returned, skip, hasMore, tasks }.",
      inputSchema: z.strictObject({
        status: text('Task status, e.g. "Active" for running tasks').optional(),
        type: text('Task type, e.g. "Scan"').optional(),
        include_archived: z.boolean().default(false).describe("Include archived tasks"),
        ...listArgs
      }),
      annotations: READ
    },
    async ({ status, type, include_archived, order = "createdOn DESC", where, ...list }, signal) => {
      const conditions = allOf(
        status !== undefined && { status },
        type !== undefined && { type },
        !include_archived && { archived: false },
        where
      );
      return listResult("tasks", await edrList("usertasks", { ...list, order, where: conditions }, signal));
    }
  );

  defineGetTool(
    server,
    "datto_edr_get_task",
    {
      title: "Get Task",
      description: "Get one task by its ID, including its status and message. Use it to follow a scan or response.",
      id: "Task ID (from datto_edr_list_tasks, or the taskId a scan or response returned)"
    },
    "usertasks"
  );

  defineTool(
    server,
    "datto_edr_list_task_items",
    {
      title: "List Task Items",
      description: "List the steps of a task and their results on each host. Returns { returned, skip, hasMore, items }.",
      inputSchema: z.strictObject({ task_id: idArg("Task ID (from datto_edr_list_tasks)"), ...listArgs }),
      annotations: READ
    },
    async ({ task_id, where, ...list }, signal) =>
      listResult("items", await edrList("userTaskItems", { ...list, where: allOf({ userTaskId: task_id }, where) }, signal))
  );

  defineTool(
    server,
    "datto_edr_list_jobs",
    {
      title: "List Jobs",
      description: "List background jobs. Returns { returned, skip, hasMore, jobs }.",
      inputSchema: z.strictObject({ state: text('Job state, e.g. "active" for running jobs').optional(), ...listArgs }),
      annotations: READ
    },
    async ({ state, where, ...list }, signal) =>
      listResult("jobs", await edrList("jobs", { ...list, where: allOf(state !== undefined && { state }, where) }, signal))
  );

  // ---- Tools that act on endpoints ----

  defineTool(
    server,
    "datto_edr_scan_host",
    {
      title: "Scan Host",
      description:
        "Start a forensic scan of one host. It runs on the endpoint and uses its resources. Without confirm: true, only returns a preview.",
      inputSchema: z.strictObject({
        ...hostArgs,
        collect: z
          .array(z.enum(COLLECTIONS))
          .min(1)
          .optional()
          .describe('What to collect. By default everything except "installed" and "hook", which are slow.'),
        confirm: confirmArg
      }),
      annotations: ACT,
      write: true
    },
    async ({ target, target_group_id, collect = DEFAULT_COLLECTIONS, confirm }, signal) => {
      if (!confirm) {
        return {
          started: false,
          preview: `Scan ${target}. Nothing has been done yet.`,
          collect,
          next: "Show this to the user. If they agree, call again with confirm: true."
        };
      }
      return start("Scan", target, target_group_id, { ...collections(collect), extensions: [] }, signal);
    }
  );

  defineTool(
    server,
    "datto_edr_isolate_host",
    {
      title: "Isolate Host",
      description:
        'Cut one host off from the network by running the "Host Isolation" extension (Windows and Linux). People using it lose their connection until datto_edr_restore_host is run. Without confirm: true, only returns a preview.',
      inputSchema: z.strictObject({ ...hostArgs, confirm: confirmArg }),
      annotations: ACT,
      write: true
    },
    async (args, signal) => runResponse(args, { name: "Host Isolation" }, {}, signal)
  );

  defineTool(
    server,
    "datto_edr_restore_host",
    {
      title: "Restore Host",
      description:
        'Reconnect an isolated host to the network by running the "Host Isolation Restore" extension. Only do this once the threat is dealt with. Without confirm: true, only returns a preview.',
      inputSchema: z.strictObject({ ...hostArgs, confirm: confirmArg }),
      annotations: ACT,
      write: true
    },
    async (args, signal) => runResponse(args, { name: "Host Isolation Restore" }, {}, signal)
  );

  defineTool(
    server,
    "datto_edr_run_response",
    {
      title: "Run Response",
      description:
        "Run any extension on one host. Some can run commands, kill processes, delete files or reboot the host, and most can't be undone. Without confirm: true, only returns a preview.",
      inputSchema: z
        .strictObject({
          ...hostArgs,
          extension_id: idArg("Extension ID (from datto_edr_list_extensions)").optional(),
          extension_name: text("Exact extension name, instead of extension_id").optional(),
          arguments: z.record(z.string(), z.unknown()).default({}).describe("Arguments for the extension"),
          confirm: confirmArg
        })
        .refine(a => (a.extension_id === undefined) !== (a.extension_name === undefined), "Pass either extension_id or extension_name"),
      annotations: ACT,
      write: true
    },
    async ({ extension_id, extension_name, arguments: args, ...host }, signal) =>
      runResponse(host, { id: extension_id, name: extension_name }, args, signal)
  );
}

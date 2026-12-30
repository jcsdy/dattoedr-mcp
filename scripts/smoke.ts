/**
 * Self-check: starts a mock Datto EDR API and the built server over HTTP, then exercises auth and
 * the tools. Exits non-zero on any failure.
 *
 *   npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fail, GROUP, ISOLATE, startMockEdr, stats, TASK, TOKEN as EDR_TOKEN } from "./mock-edr.js";

const MOCK_PORT = 4540;
const MCP_PORT = 4541;
const TOKEN = "test-bearer-token-0123456789";
const URL_BASE = `http://127.0.0.1:${MCP_PORT}`;
const WRITE_TOOLS = ["datto_edr_isolate_host", "datto_edr_restore_host", "datto_edr_run_response", "datto_edr_scan_host"];

const mock = await startMockEdr(MOCK_PORT);

function startServer(extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: {
      PATH: process.env.PATH ?? "",
      TRANSPORT: "http",
      HOST: "127.0.0.1",
      PORT: String(MCP_PORT),
      DATTO_EDR_URL: `http://127.0.0.1:${MOCK_PORT}/explorer/`,
      DATTO_EDR_API_TOKEN: EDR_TOKEN,
      MCP_BEARER_TOKEN: TOKEN,
      CHARACTER_LIMIT: "5000",
      READ_ONLY: "false",
      ...extraEnv
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  return new Promise((resolve, reject) => {
    child.stderr!.on("data", (d: Buffer) => {
      const s = d.toString();
      if (process.env.DEBUG) process.stderr.write(s);
      if (s.includes("listening")) resolve(child);
    });
    child.on("exit", code => reject(new Error(`server exited ${code}`)));
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    child.once("exit", resolve);
    child.kill();
  });
}

async function connect() {
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } }
    })
  );
  return client;
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${URL_BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body)
  });

let server = await startServer();
try {
  // ---- inbound auth ----
  const listBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await post(listBody)).status, 401, "request without bearer must be rejected");
  assert.equal((await post(listBody, { authorization: "Bearer wrong" })).status, 401, "wrong bearer must be rejected");
  const health = (await (await fetch(`${URL_BASE}/health`)).json()) as Record<string, unknown>;
  assert.equal(health.status, "ok");
  assert.equal(health.edrConfigured, true);

  // ---- older clients: classic initialize handshake ----
  const init = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "0" } }
    },
    { authorization: `Bearer ${TOKEN}` }
  );
  assert.equal(init.status, 200);
  assert.match(await init.text(), /"name":"dattoedr-mcp"/);

  // ---- tool list ----
  let client = await connect();
  const { tools } = await client.listTools();
  console.error(`tools: ${tools.length}`);
  assert.equal(tools.length, 34);
  for (const tool of tools) {
    assert.ok(tool.name.startsWith("datto_edr_"), `${tool.name} prefix`);
    assert.ok(tool.description && tool.annotations, `${tool.name} needs description + annotations`);
  }
  assert.deepEqual(tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name).sort(), WRITE_TOOLS);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { ...result, text: (result.content as { text: string }[])[0]?.text ?? "" };
  };
  /** Calls a tool that must succeed and parses its JSON, inside or outside <edr-data>. */
  const data = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    assert.ok(!result.isError, `${name}: ${result.text}`);
    return JSON.parse(/^<edr-data>\n([\s\S]*)\n<\/edr-data>/.exec(result.text)?.[1] ?? result.text);
  };
  const refused = async (name: string, args: Record<string, unknown>, why: RegExp) => {
    const result = await call(name, args);
    assert.ok(result.isError, `${name} must be refused`);
    assert.match(result.text, why);
  };

  // ---- connection and filters ----
  assert.deepEqual(await data("datto_edr_check_connection"), {
    ok: true,
    instance: `http://127.0.0.1:${MOCK_PORT}`,
    version: { version: "3.1" },
    agents: 3,
    readOnly: false
  });
  await data("datto_edr_list_agents", { hostname_contains: "a_b", active: false, last_seen_before: "2026-01-01", fields: ["hostname"] });
  assert.deepEqual(stats.filter, {
    where: { and: [{ hostname: { ilike: "%a\\_b%" } }, { active: false }, { heartbeat: { lte: "2026-01-01T00:00:00.000Z" } }] },
    limit: 51,
    skip: 0,
    order: "id",
    fields: ["hostname", "id"]
  });
  await data("datto_edr_count_agents", { hostname: "PC-1" });
  assert.deepEqual(stats.filter, { hostname: "PC-1" });
  await call("datto_edr_list_alerts", { older_than_30_days: true });
  assert.equal(stats.last, "/api/Alertsarchive");

  // ---- paging, also when the result is cut short ----
  const small = await data("datto_edr_list_alerts", { limit: 5 });
  assert.equal(small.returned, 5);
  assert.equal(small.hasMore, true);
  assert.deepEqual(stats.filter, { where: { archived: false }, limit: 6, skip: 0, order: "createdOn DESC" });
  assert.equal((await data("datto_edr_list_alerts", { limit: 5, skip: 55 })).hasMore, false);
  const cut = await data("datto_edr_list_alerts", { limit: 60 });
  assert.match(cut._truncated, /of 60 items/);
  assert.equal(cut.data.returned, cut.data.alerts.length);
  assert.equal(cut.data.hasMore, true);

  // ---- models looked up in the API description ----
  assert.equal((await data("datto_edr_list_api_models")).count, 4);
  assert.equal((await data("datto_edr_list_api_models", { model: "Agents" })).fields.heartbeat, "date-time");
  await refused("datto_edr_list_locations", {}, /LocationGroups/);

  // ---- secrets stay hidden ----
  const orgs = await data("datto_edr_list_organizations");
  assert.equal(orgs.organizations[0].name, "Contoso");
  assert.equal(orgs.organizations[0].apiKey, "[hidden]");
  assert.deepEqual(orgs.organizations[0].nested, [{ clientSecret: "[hidden]", credentialId: "c-1" }]);
  assert.ok(!(await call("datto_edr_list_audit_log")).text.includes(EDR_TOKEN));

  // ---- alert text can't close the data block; empty fields dropped ----
  const alert = await call("datto_edr_get_alert", { id: "alert-1" });
  assert.equal(alert.text.match(/<\/edr-data>/g)?.length, 1);
  assert.ok(!alert.text.includes("flagName"));

  // ---- bad input never reaches the API ----
  const before = stats.calls;
  await refused("datto_edr_get_alert", { id: "../users" }, /ID/);
  await refused("datto_edr_raw_request", { path: "credentials" }, /credentials/);
  await refused("datto_edr_raw_request", { path: "users/1/accessTokens" }, /tokens/);
  await refused("datto_edr_raw_request", { path: "../explorer" }, /path/);
  await refused("datto_edr_raw_request", { path: "targets", query: { filter: { include: "credential" } } }, /include/);
  await refused("datto_edr_list_agents", { where: { or: [{ "owner.password": { like: "a%" } }] } }, /secret/);
  assert.equal(stats.calls, before);
  await data("datto_edr_raw_request", { path: "Agents" });
  assert.deepEqual(stats.filter, { limit: 50 });
  await refused("datto_edr_get_rule", { id: "redirect" }, /failed/);
  await refused("datto_edr_get_task", { id: "missing" }, /404/);

  // ---- acting on endpoints: preview first ----
  const host = { target: "PC-1", target_group_id: GROUP };
  const preview = await data("datto_edr_isolate_host", host);
  assert.equal(preview.started, false);
  assert.equal(preview.agent.id, "agent-1");
  assert.equal((await data("datto_edr_scan_host", host)).started, false);
  assert.equal(stats.writes.length, 0, "a preview must not act");

  // ---- ambiguous hosts and extensions are refused ----
  await refused("datto_edr_isolate_host", { ...host, target: "RECEPTION", confirm: true }, /2 agents match/);
  await refused("datto_edr_run_response", { ...host, extension_name: "Copy", confirm: true }, /more than one/);
  await refused("datto_edr_run_response", { ...host, extension_name: "Nope", confirm: true }, /no extension/);
  await refused("datto_edr_run_response", { ...host, confirm: true }, /extension_id/);
  assert.equal(stats.writes.length, 0);

  // ---- confirmed actions ----
  assert.equal((await data("datto_edr_isolate_host", { ...host, confirm: true })).taskId, TASK);
  await data("datto_edr_run_response", { ...host, extension_id: "ext-3", arguments: { command: "whoami" }, confirm: true });
  await data("datto_edr_restore_host", { ...host, confirm: true });
  await data("datto_edr_scan_host", { ...host, collect: ["process"], confirm: true });
  const none = Object.fromEntries(
    "process module driver memory account artifact autostart application installed hook network events".split(" ").map(k => [k, false])
  );
  const sent = (options: unknown) => ({ path: "/api/targets/scan", body: { target: "PC-1", targetGroup: { id: GROUP }, options } });
  assert.deepEqual(stats.writes, [
    sent({ ...none, extensions: [{ id: ISOLATE, args: {}, order: 0 }] }),
    sent({ ...none, extensions: [{ id: "ext-3", args: { command: "whoami" }, order: 0 }] }),
    sent({ ...none, extensions: [{ id: "ext-2", args: {}, order: 0 }] }),
    sent({ ...none, process: true, extensions: [] })
  ]);

  // ---- a failed action is never repeated ----
  Object.assign(fail, { status: 503, headers: { "retry-after": "1" } });
  const beforeScan = stats.calls;
  await refused("datto_edr_scan_host", { ...host, confirm: true }, /Try again in 1 s/);
  assert.equal(stats.calls, beforeScan + 1);

  // ---- rate limits: a short wait is retried once, a long one reported ----
  Object.assign(fail, { status: 429, times: 1 });
  await data("datto_edr_list_agents");
  Object.assign(fail, { times: Infinity, headers: { "retry-after": "30" } });
  const limited = await call("datto_edr_list_agents");
  assert.deepEqual(limited.structuredContent, { error_type: "rate_limited", retry_after_seconds: 30 });

  // ---- errors never repeat the token ----
  Object.assign(fail, { status: 500, headers: {}, body: `{"error":{"message":"bad token ${EDR_TOKEN}"}}` });
  const broken = await call("datto_edr_list_agents");
  assert.match(broken.text, /bad token \[hidden\]/);
  fail.status = 0;
  await client.close();
  await stop(server);

  // ---- a bad token is noticed even though the version is public ----
  server = await startServer({ DATTO_EDR_API_TOKEN: "expired" });
  client = await connect();
  await refused("datto_edr_check_connection", {}, /401/);
  await client.close();
  await stop(server);

  // ---- read-only is the default and hides write tools ----
  server = await startServer({ READ_ONLY: "" });
  client = await connect();
  const ro = await client.listTools();
  assert.equal(ro.tools.length, 30);
  assert.ok(ro.tools.every(t => t.annotations?.readOnlyHint), "READ_ONLY must hide write tools");
  const writes = stats.writes.length;
  for (const name of WRITE_TOOLS) {
    await client.callTool({ name, arguments: { ...host, extension_id: "ext-3", confirm: true } }).then(
      r => assert.equal(r.isError, true),
      () => undefined
    );
  }
  assert.equal(stats.writes.length, writes, "write tools must be refused in read-only mode");
  await client.close();
  await stop(server);

  // ---- refuses to start without auth, or with an address that would leak the token ----
  await assert.rejects(startServer({ MCP_BEARER_TOKEN: "" }), /server exited 1/);
  await assert.rejects(startServer({ DATTO_EDR_URL: "http://edr.example.com" }), /server exited 1/);

  console.error("Smoke test passed");
} finally {
  await stop(server);
  mock.close();
}

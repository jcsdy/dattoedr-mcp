# Datto EDR MCP Server

[![CI](https://github.com/jcsdy/dattoedr-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/jcsdy/dattoedr-mcp/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-26-brightgreen.svg)](https://nodejs.org/)

**Give your AI assistant direct access to Datto EDR.** Triage alerts, find agents that have gone quiet, follow scans and tasks, and, if you allow it, scan or isolate a host through natural language.

This is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects Claude (or any MCP-compatible client) to the [Datto EDR API](https://edr.datto.com/help/Content/09-navigating-admin-options/api-loopback-explorer.html) (formerly Infocyte). It runs in Docker and is designed to be published with **Cloudflare Tunnel** behind **Cloudflare Access** (SSO), with a bearer token option for deployments that don't use Access.

> **Self-hosted, single tenant.** The Datto EDR API token comes from an environment variable, and people sign in with Cloudflare Access or a bearer token. Clients never send Datto EDR credentials themselves.

> **Read-only by default.** Out of the box, the server exposes only the 30 tools that read data. Set `READ_ONLY=false` to enable the 4 tools that act on live endpoints: scan, isolate, restore and run a response. See [Acting on Endpoints](#acting-on-endpoints).

## Table of Contents

- [Quick Start](#quick-start)
- [Prerequisites](#prerequisites)
- [Getting Your Datto EDR API Token](#getting-your-datto-edr-api-token)
- [Configuration (.env)](#configuration-env)
- [Docker Compose](#docker-compose)
- [Securing the Server](#securing-the-server)
  - [Cloudflare Tunnel + Access](#option-a-cloudflare-tunnel--access-sso-recommended)
  - [Bearer token](#option-b-bearer-token)
- [Connecting MCP Clients](#connecting-mcp-clients)
- [Tools](#tools)
- [Acting on Endpoints](#acting-on-endpoints)
- [Field Names](#field-names)
- [Secrets](#secrets)
- [Text From Datto EDR](#text-from-datto-edr)
- [Rate Limits](#rate-limits)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

No clone or build needed: the image is published to GitHub Container Registry.

```bash
# 1. Get the compose file and the .env template
mkdir dattoedr-mcp && cd dattoedr-mcp
curl -fsSLO https://raw.githubusercontent.com/jcsdy/dattoedr-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/jcsdy/dattoedr-mcp/main/.env.example -o .env

# 2. Configure
nano .env        # set DATTO_EDR_URL, DATTO_EDR_API_TOKEN and an auth method (see below)

# 3. Start
docker compose up -d

# 4. Check it's running
curl http://127.0.0.1:8080/health
docker compose logs -f dattoedr-mcp
```

The MCP endpoint is `http://<host>:8080/mcp`. To publish it with Cloudflare Tunnel, see [Securing the Server](#securing-the-server).

---

## Prerequisites

- **Docker** with the Compose plugin (`docker compose version` should work)
- A **Datto EDR** subscription with administrator, analyst or external analyst access, to create an API token; see [Getting Your Datto EDR API Token](#getting-your-datto-edr-api-token).
- One of:
  - a **Cloudflare** account with a domain, for Cloudflare Tunnel + Access (recommended), or
  - a **bearer token** you generate yourself (`openssl rand -hex 32`)
- Node.js 26 only if you want to build or run without Docker

---

## Getting Your Datto EDR API Token

1. Sign in to Datto EDR.
2. As an administrator, go to **Profile → Admin → Users & Tokens → API Tokens**. Everyone else: **Profile → My Settings → API Tokens**.
3. Click **Create new token**, enter a description, e.g. `dattoedr-mcp`, and click **Create**.
4. Copy the token into `DATTO_EDR_API_TOKEN`.
5. Set `DATTO_EDR_URL` to the address you open Datto EDR at, e.g. `https://yourcompany.infocyte.com`.

Things to know:

- **Copy the token straight away.** It's only shown once.
- **Tokens expire one year after they're created.** Set a reminder to replace it.
- **Everyone who can use the server gets what the token can reach**, across all organizations, so choose who can sign in with that in mind.
- **Use a separate token** for this server, so you can revoke it without affecting anything else.

---

## Configuration (.env)

Docker Compose reads `.env` from the same folder as `docker-compose.yml` and passes the values to the container. Start from the template ([`.env.example`](.env.example)) and edit it.

### Required

| Variable | Description |
|---|---|
| `DATTO_EDR_URL` | Your instance's address, e.g. `https://yourcompany.infocyte.com` |
| `DATTO_EDR_API_TOKEN` | Datto EDR API token |
| **At least one auth method:** | |
| `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` | Cloudflare Access: your team domain (e.g. `acme.cloudflareaccess.com`) and the Access application's AUD tag. |
| `MCP_BEARER_TOKEN` | Static bearer token(s), comma-separated. |

The HTTP server **refuses to start** with no auth method configured, unless you set `ALLOW_UNAUTHENTICATED=true` (only for a port reachable solely from a trusted network).

### Optional

| Variable | Default | Description |
|---|---|---|
| `READ_ONLY` | `true` | Set to `false` to enable scanning, isolating and running responses; see [Acting on Endpoints](#acting-on-endpoints) |
| `ALLOWED_HOSTS` | any | Host-header allowlist (DNS-rebinding protection), e.g. your public hostname plus `localhost` |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Needed only for the bundled `cloudflared` service (`--profile tunnel`) |
| `DATTO_EDR_REQUEST_TIMEOUT_MS` | `60000` | Datto EDR request timeout |
| `DATTO_EDR_UNTRUSTED_MARKERS` | `on` | `off` stops marking Datto EDR text as data; see [Text From Datto EDR](#text-from-datto-edr) |
| `CHARACTER_LIMIT` | `50000` | Maximum characters per tool result |
| `MCP_PATH` | `/mcp` | MCP endpoint path |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` (JSON logs on stderr) |
| `TRANSPORT` / `HOST` / `PORT` | `http` / `0.0.0.0` / `8080` | Set by the Docker image; change only when running outside Docker |
| `ALLOW_UNAUTHENTICATED` | `false` | Allow HTTP with no inbound auth |

The compose file passes through the required settings plus `READ_ONLY`, `ALLOWED_HOSTS` and `LOG_LEVEL`. To use any other setting from this table, add it under `environment:` in `docker-compose.yml`, e.g. `CHARACTER_LIMIT: ${CHARACTER_LIMIT:-50000}`.

### Example `.env`

```bash
# --- Datto EDR ---
DATTO_EDR_URL=https://yourcompany.infocyte.com
DATTO_EDR_API_TOKEN=paste-api-token

# --- Auth: Cloudflare Access (recommended) ---
CF_ACCESS_TEAM_DOMAIN=acme.cloudflareaccess.com
CF_ACCESS_AUD=4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2

# --- Auth: bearer token (optional, or instead of Cloudflare Access) ---
MCP_BEARER_TOKEN=

# --- Server ---
ALLOWED_HOSTS=dattoedr-mcp.example.com,localhost,127.0.0.1,dattoedr-mcp
READ_ONLY=true

# --- Cloudflare Tunnel (only with --profile tunnel) ---
CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
```

> Never commit `.env`; it's already in `.gitignore`.

---

## Docker Compose

```yaml
services:
  dattoedr-mcp:
    container_name: dattoedr-mcp
    image: ghcr.io/jcsdy/dattoedr-mcp:latest
    restart: unless-stopped
    ports:
      - 8080:8080
    environment:
      DATTO_EDR_URL: ${DATTO_EDR_URL}
      DATTO_EDR_API_TOKEN: ${DATTO_EDR_API_TOKEN}
      CF_ACCESS_TEAM_DOMAIN: ${CF_ACCESS_TEAM_DOMAIN:-}
      CF_ACCESS_AUD: ${CF_ACCESS_AUD:-}
      MCP_BEARER_TOKEN: ${MCP_BEARER_TOKEN:-}
      READ_ONLY: ${READ_ONLY:-true}
      ALLOWED_HOSTS: ${ALLOWED_HOSTS:-}
      LOG_LEVEL: ${LOG_LEVEL:-info}
```

The full [`docker-compose.yml`](docker-compose.yml) also has an optional `cloudflared` service, which only starts with `--profile tunnel`.

| | |
|---|---|
| **Image** | `ghcr.io/jcsdy/dattoedr-mcp`, Node 26 Alpine, for `linux/amd64` and `linux/arm64` |
| **Port** | `8080` (MCP endpoint `/mcp`, health check `/health`) |
| **Volume** | None needed: the server keeps no state on disk |

### Image tags

| Tag | Contents |
|---|---|
| `latest` | Latest build of `main` |
| `1.0.0`, `1.0`, `1` | Releases (pin one of these in production, e.g. `image: ghcr.io/jcsdy/dattoedr-mcp:1.0.0`) |
| `sha-<commit>` | A specific commit |

### Start and stop

```bash
docker compose up -d                       # server only
docker compose --profile tunnel up -d      # server + Cloudflare Tunnel

docker compose ps                          # status and health
docker compose logs -f dattoedr-mcp        # follow server logs
docker compose up -d                       # apply changes after editing .env
docker compose down                        # stop
```

### Updating

```bash
docker compose pull
docker compose up -d
```

### Building the image yourself

To run your own changes instead of the published image:

```bash
git clone https://github.com/jcsdy/dattoedr-mcp.git
cd dattoedr-mcp
cp .env.example .env       # then edit
docker build -t ghcr.io/jcsdy/dattoedr-mcp:latest .
docker compose up -d
```

Compose uses the image you just built because it has the same name. Run `docker compose pull` later to go back to the published one.

### Without Compose

```bash
docker run -d \
  --name dattoedr-mcp \
  --env-file .env \
  -p 8080:8080 \
  --restart unless-stopped \
  ghcr.io/jcsdy/dattoedr-mcp:latest
```

---

## Securing the Server

A request is accepted if **any** auth method you've turned on accepts it. The Datto EDR API token never comes from the client: every request uses `DATTO_EDR_API_TOKEN` from `.env`.

### Option A: Cloudflare Tunnel + Access (SSO). Recommended.

Cloudflare Tunnel publishes the server without opening any ports. Cloudflare Access puts your SSO login in front of it, and its **Managed OAuth** feature lets Claude complete that login. The server itself has no login page: it checks the signed token (`Cf-Access-Jwt-Assertion`) that Access adds to every request, so anything that bypasses Cloudflare is rejected.

All of these steps are in the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/).

#### 1. Create the tunnel

1. Go to **Networks → Tunnels → Create a tunnel**, choose **Cloudflared**, and give it a name.
2. Copy the tunnel token (the long `eyJ...` string in the install command) into `CLOUDFLARE_TUNNEL_TOKEN` in your `.env`.
3. Under **Public hostnames**, add a hostname, e.g. `dattoedr-mcp.example.com`:
   - **Type:** `HTTP`
   - **URL:** `dattoedr-mcp:8080` (the Compose service name). If you run `cloudflared` outside this compose file, use `localhost:8080` or the server's IP instead.

#### 2. Create the Access application

1. Go to **Access → Applications → Add an application → Self-hosted**.
2. Set the **domain** to your public hostname, e.g. `dattoedr-mcp.example.com`, with no path.
3. Add an **Access policy**, e.g. **Allow** with an **Include** rule for your SSO group or email domain. Only these people will be able to use the connector.
4. Save the application. Create only **one** Access application for this hostname, or it's unclear which one applies.

#### 3. Turn on Managed OAuth

Open the application, go to **Additional settings → OAuth**, and configure **Managed OAuth**:

| Setting | Value |
|---|---|
| **Allow localhost clients** | On (needed for Claude Code and other local tools) |
| **Allow loopback clients** | On |
| **Allowed redirect URIs** | Add both:<br>`https://claude.ai/api/mcp/auth_callback`<br>`https://claude.com/api/mcp/auth_callback` |
| **Grant session duration** | How long Claude stays connected before you sign in again, e.g. `168h` (7 days). "Same as session duration" often means signing in daily. |
| **Access token lifetime** | Default (15 minutes). Claude renews these automatically. |

Save. Claude's callback is currently `claude.ai`, and the `claude.com` one is listed in case it changes.

If you register the server under Cloudflare's **MCP servers** screen instead, turn on **Protect this server with Managed OAuth**. Don't use its **OAuth credentials** options (Automatic / Manual): those are for MCP servers that run their own OAuth, and this one doesn't.

#### 4. Connect the server to Access

In the application's **Additional settings → AUD tag**, copy the tag. Then set these in your `.env`:

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com   # Zero Trust → Settings: "Team domain"; no https://
CF_ACCESS_AUD=<the AUD tag>
ALLOWED_HOSTS=dattoedr-mcp.example.com,localhost,127.0.0.1
```

Keep `127.0.0.1` in `ALLOWED_HOSTS`: Docker's health check uses it.

#### 5. Start everything

```bash
docker compose --profile tunnel up -d
docker compose logs -f dattoedr-mcp
```

Then [add the connector in Claude](#claude-claudeai-desktop-mobile).

### Option B: bearer token

For deployments without Cloudflare Access, such as a private network, another reverse proxy, or scripts:

```bash
openssl rand -hex 32      # put the result in MCP_BEARER_TOKEN
```

Clients send `Authorization: Bearer <token>`. To rotate without downtime, list the old and new tokens comma-separated, move clients over, then remove the old one.

You can turn on both options, e.g. staff sign in with SSO through Access while an automation uses a bearer token. In that case the Access application must also let the automation through, for example with a service-token policy.

---

## Connecting MCP Clients

### Claude (claude.ai, desktop, mobile)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Enter a name, e.g. `Datto EDR`, and the URL `https://dattoedr-mcp.example.com/mcp` (with `/mcp` on the end). Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. Claude opens your Cloudflare Access login; sign in with SSO.
4. Once connected, ask Claude to run `datto_edr_check_connection` to confirm the Datto EDR side works.

claude.ai connectors support OAuth only, so they need [Option A](#option-a-cloudflare-tunnel--access-sso-recommended). On a Team or Enterprise plan, an owner may need to add the connector for the organisation first.

### Claude Code

```bash
# Behind Cloudflare Access (OAuth sign-in in the browser)
claude mcp add --transport http dattoedr https://dattoedr-mcp.example.com/mcp

# With a bearer token
claude mcp add --transport http dattoedr https://dattoedr-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### Local stdio (Claude Desktop config, no Docker networking)

```json
{
  "mcpServers": {
    "dattoedr": {
      "command": "node",
      "args": ["/path/to/dattoedr-mcp/dist/index.js"],
      "env": {
        "TRANSPORT": "stdio",
        "DATTO_EDR_URL": "https://yourcompany.infocyte.com",
        "DATTO_EDR_API_TOKEN": "your-api-token"
      }
    }
  }
}
```

stdio needs no inbound auth: only the local client can reach it.

---

## Tools

Read tools are always available. Write tools act on live endpoints, and only appear when `READ_ONLY=false`.

| Area | Read | Write |
|---|---|---|
| Connection & API | `datto_edr_check_connection`, `datto_edr_list_api_models`, `datto_edr_raw_request` | – |
| Alerts | `datto_edr_list_alerts`, `datto_edr_get_alert`, `datto_edr_count_alerts`, `datto_edr_list_alert_details` | – |
| Agents | `datto_edr_list_agents`, `datto_edr_get_agent`, `datto_edr_count_agents` | – |
| Target groups | `datto_edr_list_target_groups`, `datto_edr_get_target_group`, `datto_edr_list_addresses` | – |
| Organizations | `datto_edr_list_organizations`, `datto_edr_get_organization`, `datto_edr_list_locations`, `datto_edr_get_location`, `datto_edr_list_integrations` | – |
| Scans & tasks | `datto_edr_list_scans`, `datto_edr_get_scan`, `datto_edr_list_tasks`, `datto_edr_get_task`, `datto_edr_list_task_items`, `datto_edr_list_jobs` | `datto_edr_scan_host`, `datto_edr_isolate_host`, `datto_edr_restore_host`, `datto_edr_run_response` |
| Rules & extensions | `datto_edr_list_rules`, `datto_edr_get_rule`, `datto_edr_list_extensions`, `datto_edr_get_extension`, `datto_edr_list_action_types` | – |
| Audit log | `datto_edr_list_audit_log` | – |

Every tool carries MCP annotations, so clients can require approval for anything that isn't read-only. Keep approval on for all four write tools.

Closing alerts isn't supported, because Datto doesn't document a way to do it through the API.

### Example prompts

- "Show me today's high severity alerts, grouped by host."
- "Which agents haven't checked in for 14 days?"
- "Did last night's scan of Contoso finish, and did any host fail?"
- "Isolate RECEPTION-PC." (needs `READ_ONLY=false`)

---

## Acting on Endpoints

With `READ_ONLY=false`, four tools can act on real machines:

| Tool | What it does |
|---|---|
| `datto_edr_scan_host` | Runs a forensic scan on the host |
| `datto_edr_isolate_host` | Cuts the host off from the network, using the "Host Isolation" extension (Windows and Linux). Its user loses their connection. |
| `datto_edr_restore_host` | Reconnects an isolated host, using the "Host Isolation Restore" extension |
| `datto_edr_run_response` | Runs **any** extension in your Datto EDR, with any arguments. Datto's own include Run Command, Terminate Process, Delete File and Force System Reboot. |

Treat `datto_edr_run_response` as remote control of every endpoint the token can reach.

Safeguards:

- **Preview first.** Without `confirm: true`, a tool only reports what it would do. The AI sets `confirm` itself, so the real check is your client asking you to approve the call.
- **No guessing.** Datto EDR finds a host by name or IP address, and two customers can have the same one. If more than one agent matches, isolate, restore and run response refuse to act. The same goes for two extensions with the same name.
- **No repeats.** An action that fails or times out is never sent again automatically.

An action is only *started* when the tool returns. Check `datto_edr_get_task` for the result.

---

## Field Names

Datto doesn't publish a list of API fields, and they can differ between versions. The list tools take a `where` filter for anything they have no argument for. Ask the assistant to run `datto_edr_list_api_models` for a model first, e.g. `Alerts`: it reads the field names from your instance.

Organizations, locations and integrations are looked up the same way. If your instance doesn't have one of them, the tool lists the closest matches.

---

## Secrets

The API can hold scan credentials and the keys of your integrations. Fields whose name ends in something like `password`, `secret`, `token` or `apiKey` are replaced with `[hidden]`, can't be filtered on, and `datto_edr_raw_request` refuses models that hold credentials.

**What this can't catch:** a secret under an ordinary field name, or inside free text such as a command line. Those are ordinary text to Datto EDR, so the AI can read them.

---

## Text From Datto EDR

An EDR reports on what attackers do, so file names, command lines, process names and hostnames are often chosen by them. Someone could write such text to look like instructions to the AI. The server wraps results in `<edr-data>` tags with a reminder to treat them as data.

This makes such an attack less likely to work, but it's no guarantee. What really limits the damage is keeping `READ_ONLY=true` and requiring approval for write tools.

---

## Rate Limits

If Datto EDR asks the server to wait 10 seconds or less, a read is retried once. Otherwise the tool returns a structured error with `retry_after_seconds`, telling the model how long to wait. Scans and responses are never repeated automatically.

---

## Development

```bash
git clone https://github.com/jcsdy/dattoedr-mcp.git
cd dattoedr-mcp
npm install
```

```bash
npm run build     # compile TypeScript to dist/
npm run smoke     # run the built server against a mock Datto EDR API (auth, rate limits, tools)
npm run dev       # watch mode (set the env vars first)
npm start         # run dist/index.js
```

### Publishing a release

The [Publish Docker image](.github/workflows/docker-publish.yml) workflow builds and pushes the image on every push to `main` (`latest`) and on every version tag:

```bash
git tag v1.0.0
git push origin v1.0.0     # publishes 1.0.0, 1.0 and 1
```

**First publish only:** GitHub creates the package as private. To let `docker compose pull` work without logging in, open the package on GitHub (your profile → **Packages** → `dattoedr-mcp`) → **Package settings** → **Change visibility** → **Public**.

### Project structure

```
dattoedr-mcp/
├── src/
│   ├── index.ts              # Entry point: server factory, HTTP/stdio transport
│   ├── config.ts             # Environment configuration
│   ├── auth.ts               # Cloudflare Access JWT + bearer token middleware
│   ├── log.ts                # JSON logger (stderr)
│   ├── secrets.ts            # Hides passwords, keys and tokens in results
│   ├── untrustedContent.ts   # Marks text from Datto EDR as data
│   ├── edr/
│   │   ├── client.ts         # Datto EDR API client: requests, paging, rate limits
│   │   └── catalog.ts        # The instance's own API description
│   └── tools/                # One file per API area
├── scripts/
│   ├── smoke.ts              # End-to-end self-test
│   └── mock-edr.ts           # Mock Datto EDR API used by the self-test
├── Dockerfile                # Node 26 Alpine, non-root, healthcheck
├── docker-compose.yml        # Pulls the published image; optional cloudflared
└── .env.example              # Configuration template
```

Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), Express, Zod 4 and `jose`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `docker compose up` says the image is denied or not found | The package hasn't been published yet, or is still private. See the first-publish steps in [Publishing a release](#publishing-a-release), or build it yourself. |
| Container exits with "Refusing to start the HTTP server without authentication" | Set `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` and/or `MCP_BEARER_TOKEN` in `.env`. |
| Container exits with "DATTO_EDR_URL must…" | Use your instance's `https://` address, e.g. `https://yourcompany.infocyte.com`. |
| Tools say credentials are missing, or `/health` shows `"edrConfigured": false` | Set `DATTO_EDR_URL` and `DATTO_EDR_API_TOKEN`, then `docker compose up -d`. |
| "Datto EDR rejected the API token" | Wrong token, a revoked or expired one (they last a year), or the wrong `DATTO_EDR_URL`. |
| Tool calls fail with 403 | The token's user doesn't have access to that data or action. |
| HTTP 400 from a list tool | Usually a field name your instance doesn't have. See [Field Names](#field-names). |
| "2 agents match" | See [Acting on Endpoints](#acting-on-endpoints). |
| Write tools are missing | `READ_ONLY` defaults to `true`. Set `READ_ONLY=false` and restart. |
| HTTP 429 | See [Rate Limits](#rate-limits). |
| Claude's sign-in fails with a redirect URI error | Add both Claude callback URLs to **Allowed redirect URIs** in the Access application's Managed OAuth settings. |
| Sign-in works but every tool call gets 401 | `CF_ACCESS_AUD` doesn't match the application's AUD tag, or `CF_ACCESS_TEAM_DOMAIN` includes `https://`. The logs show "Rejected Cloudflare Access JWT". |
| Container shows `unhealthy` | `ALLOWED_HOSTS` is set but doesn't include `127.0.0.1`. |
| 403 "Invalid Host" | Add the hostname in the error to `ALLOWED_HOSTS`. |
| Check auth end to end | Ask the assistant to run `datto_edr_check_connection`. |

## License

Apache License 2.0. See [LICENSE](LICENSE).

Based on Datto EDR MCP Server by Fouad Hellal, also under Apache 2.0, and substantially changed.

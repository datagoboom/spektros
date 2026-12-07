# Spektros

Spektros is a security analysis and dynamic instrumentation tool for Electron applications. It injects a control hook into a target app, then drives the running process over an authenticated local protocol: enumerating execution contexts, running code in any of them, attaching the DevTools Protocol, streaming events, and running security probes.

It is built as a framework-agnostic core (`src/core`). The primary clients are headless:

- an MCP server (`src/mcp`) that exposes the core as agent tools over stdio
- a CLI (`src/cli`)

A desktop GUI (`src/main`, `src/preload`, `src/renderer`) is also present over the same core. See the note at the end.

## Architecture

`src/core` contains no Electron or UI imports. The clients are thin adapters over it.

| Module         | Purpose                                                         |
| -------------- | --------------------------------------------------------------- |
| `config.js`    | Default runtime configuration (paths, hosts, ports, timeouts)   |
| `asar.js`      | ASAR extract, search, repack, file tree                         |
| `hook.js`      | The control hook injected into the target (a templated string)  |
| `inject.js`    | Injection engine: asar and unpacked apps, backups, ESM support  |
| `callhome.js`  | Receives beacons from injected apps (EventEmitter)              |
| `control.js`   | Client for the hook control contract (used by every adapter)    |
| `session.js`   | Session registry built from beacons                             |
| `launcher.js`  | Spawns and tears down target processes as process groups        |
| `harness.js`   | Provision and deprovision (inject, launch, wait, restore)       |
| `probes.js`    | Security probe registry and suite runner                        |
| `cdptools.js`  | Higher level CDP recipes (evaluate, screenshot, intercept, DOM) |
| `cdpclient.js` | Remote CDP transport over a browser `--remote-debugging-port`   |
| `fleet.js`     | Dial-out relay for hooks behind NAT                             |

## The control hook

`inject.js` prepends `hook.js` to the target's main script. The hook starts an HTTP control server inside the app and, when enabled, sends periodic call-home beacons carrying its `uuid`, control token, and port.

Every control request must carry the token in the `x-spektros-token` header. The token is generated per injection and checked with a constant-time comparison. Without it, the endpoints return 401.

### Control contract

| Method and path                         | Purpose                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /info`                             | App, system, and window information                                             |
| `GET /manifest`                         | Hook version, contract generation, feature flags, event channels, routes        |
| `GET /contexts[?targets=1]`             | The execution context graph (see below)                                         |
| `GET /children`                         | Node utilityProcess children with inspector ports (when child inspection is on) |
| `POST /console`                         | Queue code for execution, returns `{ jobId }`                                   |
| `GET /result/:jobId`                    | Fetch a job result (consumed once terminal)                                     |
| `GET /events[?since=&channels=]`        | Poll the event bus by cursor                                                    |
| `GET /events/stream[?since=&channels=]` | Server-sent event stream                                                        |
| `POST /cdp/attach`                      | Attach a CDP session to a context                                               |
| `POST /cdp/send`                        | Send one CDP command                                                            |
| `GET /cdp/events?session=&since=`       | Poll buffered CDP events by cursor                                              |
| `POST /cdp/detach`                      | Detach a CDP session                                                            |
| `GET /cdp/sessions`                     | List active CDP sessions                                                        |

`POST /console` body: `{ data, process?, context?, world? }`. `data` is base64-encoded source. `process` is the legacy selector (`main` or `renderer`). `context` targets a specific realm by id. `world` selects a renderer world (`main`, `isolated`, or a numeric world id). The result is projected to a JSON-safe shape before it is returned, so values such as DOM nodes, functions, class instances, and cycles do not break serialization.

## Execution contexts

The hook enumerates every execution context and gives each a stable id. `GET /contexts` returns the graph.

| Id form                     | Context                                                                    |
| --------------------------- | -------------------------------------------------------------------------- |
| `main`                      | The node main process                                                      |
| `wc:<id>`                   | A webContents (window, webview, browserView, devtools, background page)    |
| `wc:<id>/frame:<fid>`       | A subframe, including a cross-origin iframe                                |
| `proc:<pid>`                | A utilityProcess or GPU child, enumerated from `app.getAppMetrics`         |
| `wc:<id>#target:<targetId>` | A CDP worker, service worker, or OOP iframe target (requires `?targets=1`) |

Reachability:

- `main`: code evaluation in the node context, and CDP via the node `inspector` module.
- `wc:<id>` and frames: code evaluation in the page world or an isolated world, and CDP via `webContents.debugger`.
- Workers, service workers, and OOP iframes: discoverable with `?targets=1`. Execution requires the remote debugging transport (see below), because `webContents.debugger` does not round-trip flattened sub-session responses in current Electron.
- `proc:<pid>`: a utilityProcess or GPU child. Enumerated from `app.getAppMetrics` and not driveable through the hook. A node utilityProcess child (such as an app's extension host) becomes driveable when the hook is injected with child inspection enabled: it opens a node inspector on each child, reports them at `GET /children`, and the remote debugging transport connects to the child's inspector port.

## Remote debugging transport

`cdpclient.js` connects a DevTools Protocol client directly to an app's browser endpoint, which supports flattened multi-session CDP and can drive sub-targets the in-process hook cannot.

Launch the target with `--remote-debugging-port=<port> --remote-allow-origins=*`, then connect. The client turns on `Target.setAutoAttach` at the browser session and cascades it to every attached session, so pages and their nested workers and iframes attach and their sessions are tracked. Attaching to a target id returns the tracked session, which is required for workers (a direct `Target.attachToTarget` on the browser session does not yield a working session for a worker).

The same client also connects to a node inspector endpoint (it reads the target websocket from `/json/list` when `/json/version` has none, and skips browser auto-attach). This is how a node utilityProcess child is driven: see child inspection below.

MCP tools: `rdp_connect`, `rdp_targets`, `rdp_attach`, `rdp_send`, `rdp_events`, `rdp_close`.

### Child inspection

When the hook is injected with child inspection enabled (`inspectChildren`), it patches `utilityProcess.fork` at load so each child the app forks opens a node inspector on a port assigned from `inspectBase`. `GET /children` reports each child's service name, pid, and inspector port. Connecting the remote debugging transport to that port reaches the child's Node context (`require`, `process`, `fs`, `child_process`). This is the path to an app's extension host and similar node children, which are not CDP targets on the browser endpoint. It is opt-in because patching the fork path affects how the app spawns its children.

MCP tool: `list_node_children`.

## Events

The event bus carries context lifecycle and console output from every webContents. Channels: `console`, `context.created`, `context.navigated`, `context.destroyed`, `context.gone`. Consumers poll `GET /events?since=<cursor>` or hold `GET /events/stream` for push with backlog replay.

## Probes and scanning

A probe is a code snippet run in the target plus an evaluation that produces a pass or fail verdict. Each probe declares the realm it runs in: `main`, `renderer`, `worker`, or `node-child`.

Built-in probes: `context-isolation`, `node-integration`, `sandbox`, `web-security`, `devtools-closed` (main), `renderer-node-unreachable` (renderer), `worker-no-node` (worker, detects `nodeIntegrationInWorker`), and `node-child-capabilities` (node-child, informational).

Two runners:

- `run_suite` drives `main` and `renderer` probes over the hook and returns a report. It skips probes in other realms.
- `run_realm_suite` enumerates every realm instance in the target (main, each window renderer, each worker, each node utilityProcess child) and runs each probe against all matching instances. Worker realms require the app launched with `--remote-debugging-port`; node-child realms require injecting with `inspectChildren`. Info-severity probes gather data and do not gate the verdict. Results are keyed by realm instance.

The CLI `scan` command provisions a target, runs the main and renderer suite, prints a report, and tears the target down, exiting non-zero when a probe fails.

## Injection

`inject.js` supports two target shapes:

- An `.asar` file: extract, prepend the hook to the main script, back up the original, repack.
- An unpacked app directory or a main script file: prepend the hook on disk, backing up the entry file. No repack.

The main script is resolved from `package.json` `main` first, then common names, then a file scan. ESM entries (`.mjs`, or a non-`.cjs` file in a `"type":"module"` package) are supported by prepending a `createRequire` shim so the CommonJS hook's `require` resolves. Backups are restored on deprovision.

ASAR integrity validation (macOS and Windows) is not handled; Linux does not enforce it.

## Fleet transport

For hooks that cannot accept inbound connections, `fleet.js` runs a relay. The hook dials out, registers, and long-polls for commands, relaying each to its own loopback control server. The control client routes a fleet target through the relay, so the full control contract works over the outbound channel. The MCP server runs the relay when `SPEKTROS_FLEET_PORT` is set, and injection enables dial-out when `enableFleet` is passed.

## MCP server

Build and run:

```bash
npm run build:headless
npm run mcp
```

The server exposes the core over stdio. stdout carries JSON-RPC only; core logging is routed to stderr. Tool groups:

- Sessions and status: `server_status`, `list_sessions`, `get_session`
- Static analysis: `analyze_asar`, `search_asar`, `read_asar_file`
- Injection and backups: `inject_hook`, `inject_payload`, `list_backups`, `restore_backup`, `delete_backup`
- Live target: `app_info`, `manifest`, `list_contexts`, `list_node_children`, `run_code`, `get_events`
- CDP (in-process): `cdp_attach`, `cdp_send`, `cdp_events`, `cdp_detach`, `cdp_sessions`
- CDP (remote transport): `rdp_connect`, `rdp_targets`, `rdp_attach`, `rdp_send`, `rdp_events`, `rdp_close`
- Bug-finder recipes: `screenshot`, `capture_dom`, `intercept_once`
- Process lifecycle: `launch_app`, `stop_app`, `list_processes`, `get_process_logs`, `provision`, `deprovision`
- Probes: `list_probes`, `run_probe`, `run_suite`, `run_realm_suite`
- Fleet: `fleet_sessions`

Target resolution accepts a known session `uuid` or explicit `ip`, `port`, and `token`. When a fleet relay is active and a uuid is registered there, it is driven over the relay automatically.

## CLI

Build and run:

```bash
npm run build:headless
node out/cli/index.mjs <command>
```

The build installs a `spektros` bin pointing at `out/cli/index.mjs`.

Commands:

- `probes` lists the available probes.
- `analyze <app.asar> [--glob <pattern>] [--search <query>]` lists or searches an archive.
- `scan <app.asar> --command <bin> [--arg <a>]... [--env KEY=VAL]... [--uuid <id>] [--isolate] [--probe <id>]... [--timeout <ms>] [--keep] [--json]` provisions, runs the suite, prints a report, and deprovisions.

On headless Linux, wrap the app with a virtual display, for example `--command xvfb-run --arg <bin>`.

## Environment variables

| Variable                 | Effect                                            |
| ------------------------ | ------------------------------------------------- |
| `SPEKTROS_USER_DATA`     | Base path for payloads, backups, and temp data    |
| `SPEKTROS_CALLHOME_HOST` | Call-home bind host                               |
| `SPEKTROS_CALLHOME_PORT` | Call-home port                                    |
| `SPEKTROS_FLEET_PORT`    | Enables the fleet relay on this port (MCP server) |

## Security

This tool is for security analysis and testing. Obtain authorization before using it against any application. The control endpoints grant code execution inside the target and are gated only by the per-injection token, so the control host and token are sensitive.

## GUI

A desktop GUI over the same core exists in `src/main`, `src/preload`, and `src/renderer`. It has open issues, mostly in the UI. Run it with `npm run dev` (development) or `npm run start` (preview a build); package it with `npm run build` and the per-platform `build:linux`, `build:win`, `build:mac` scripts.

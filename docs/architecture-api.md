# Architecture snapshot API

The office stores one live infrastructure snapshot for the Architecture & Ops drawer.
Nothing here calls a model. `infra-sre-office-report.py` already posts to `POST /api/status`
with `Authorization: Bearer $OFFICE_TOKEN`. Send the same token to `POST /api/architecture`.

The snapshot is written to `data/architecture.json`, next to `data/state.json`. In the
Coolify container that path is `/app/data/architecture.json` when the app root is `/app`.
Mount that directory the same way office state is mounted so the snapshot survives restarts.

## Auth

`POST /api/architecture` uses the same bearer check as `POST /api/status`.

- When `OFFICE_TOKEN` is set and `OFFICE_PASSWORD` is not, a missing or wrong token returns `401`:

```json
{ "error": "missing or wrong OFFICE_TOKEN" }
```

- Send `Authorization: Bearer <OFFICE_TOKEN>` with that exact `Bearer ` prefix.
- When `OFFICE_TOKEN` is unset, the post is accepted, same as status on localhost.
- When `OFFICE_PASSWORD` is also set, a post with the correct bearer token is accepted without a browser session. A post with no valid bearer token returns `401` `{ "error": "locked" }`.
- `GET /api/architecture` does not require the bearer token. It follows the same session rule as `GET /api/state`. Behind oauth2-proxy, leave `OFFICE_PASSWORD` unset so the proxy is the browser login and the reporter can still post with the bearer token.

## `GET /api/architecture`

Returns the latest stored document, or a null snapshot before the first post. `Cache-Control: no-store`.

```json
{ "snapshot": null, "receivedAt": null }
```

```json
{
  "receivedAt": "2026-12-13T03:42:11.123Z",
  "snapshot": {}
}
```

`receivedAt` is the server clock in UTC (`Date.toISOString()`), not a field from the body.

## `POST /api/architecture`

`Content-Type: application/json`. Maximum body size is 750 KB (`413` `{ "error": "body too large" }`).
Invalid JSON or a schema error is `400` `{ "error": "<reason>" }`. A successful post replaces the previous snapshot:

```json
{ "ok": true, "receivedAt": "2026-12-13T03:42:11.123Z" }
```

Unknown fields are rejected. That includes a typo at the top level and unknown keys inside nested objects, so a renamed field fails the post instead of disappearing. Timestamps are stored as UTC ISO-8601. Money is rounded to cents. `capMiB: 0` and `capMiB: null` both mean uncapped.

## Snapshot schema

| Field | Required | Notes |
|---|---|---|
| `capturedAt` | no | ISO-8601 time the reporter collected the data |
| `generatedBy` | no | Short source name, for example `infra-sre-office-report.py` |
| `host` | no | Host facts for the RAM card and the Host OS node |
| `budget` | no | Monthly budget. `monthlyUsd` is required when `budget` is present |
| `costs` | no | Line items. The spend card sums `monthlyUsd`. If `costs` is empty, the card uses `budget.estimatedUsd` |
| `containers` | no | One row per container |
| `certs` | no | Public Let's Encrypt certs and internal CA certs |
| `endpoints` | no | Hostname health, joined onto topology nodes |
| `topology` | no | Nodes and edges. If omitted or `nodes` is empty, the drawer draws the standard coolify-host map |
| `watchlist` | no | Items with a status tag |

### `host`

| Field | Notes |
|---|---|
| `name`, `label`, `plan`, `region`, `ipv4` | Shown in the drawer header |
| `os`, `kernel`, `cpu`, `uptime` | Host OS node |
| `firewall` | Shown on the Cloud Firewall node |
| `rebootRequired` | Boolean |
| `load` | 1 to 3 numbers |
| `ram` | `totalMiB`, `usedMiB`, `availableMiB`, `buffCacheMiB`, `swapTotalMiB`, `swapUsedMiB`. Used percent is `usedMiB / totalMiB` |
| `disk` | `mount`, `totalGB`, `usedGB`, `usedPercent` |
| `tailscale` | `version`, `ip`, `name`, `tailnet` |
| `volumes[]` | `name`, `mount`, `sizeGB`, `usedGB`, `usedPercent` |
| `images[]` | `name`, `stage`, `sizeMB`, `note` |

### `budget` and `costs`

`budget.monthlyUsd` is the budget line. Optional `budget.estimatedUsd` is only used when `costs` is omitted. Optional `budget.currency` is a label; the drawer formats USD.

Each cost is `{ id?, label, monthlyUsd, detail?, group? }`. `label` and `monthlyUsd` are required.

### `containers[]`

| Field | Required | Notes |
|---|---|---|
| `name` | yes | Container name |
| `ramMiB` | yes | Live memory |
| `capMiB` | no | Number, or `null` / `0` for uncapped. The table prints "Uncapped" |
| `stack` | no | `Coolify Core`, `PoC Stack`, or `Other Apps`. Aliases `coolify`, `coolify-core`, `poc`, `poc-stack`, `jumpbox`, and `other` are normalized. Anything else is kept and grouped under Other Apps |
| `status` | no | Defaults to `running`. Use `healthy` when a healthcheck passes and `running` when the container is up with no healthcheck (`health=none`). Both count as up, along with `unhealthy` and `restarting`. `exited`, `dead`, and `stopped` do not |
| `image`, `nodeId`, `uptime` | no | `nodeId` joins the row to a topology node |

### `certs[]`

| Field | Required | Notes |
|---|---|---|
| `name` | yes | Label in the table and on the earliest-expiry card |
| `notAfter` | no | ISO-8601, or `null` when there is no certificate. Null dates are skipped for "earliest" |
| `kind` | no | `letsencrypt` (aliases `le`, `acme`), `internal` (aliases `ca`, `internal-ca`), or `other` |
| `hosts` | no | Array of hostnames |
| `issuer`, `note`, `id` | no | |
| `autoRenew` | no | Boolean. Let's Encrypt rows should set `true` |

The earliest card uses the soonest `notAfter`.

### `endpoints[]`

`service` is required. Optional: `hostname`, `nodeId`, `containers` (array of container names), `port`, `exposure`, `health`, `note`. `health` is a short status such as `200`, `302`, or `401`. The node detail lists an endpoint when `nodeId` matches, or when `containers` overlaps the node's container list.

### `topology`

```json
{
  "nodes": [{ "id": "proxy", "label": "coolify-proxy", "layer": "proxy", "detail": "Traefik", "status": "ok" }],
  "edges": [{ "from": "firewall", "to": "proxy", "label": "", "dashed": false }]
}
```

`id`, `label`, and `layer` are required on each node. `layer` is `edge`, `proxy`, `core`, `apps`, or `host`. The drawer filters are:

| Filter | Layers |
|---|---|
| Full Stack | all |
| Edge & Coolify Core | `edge`, `proxy`, `core` |
| Managed Apps | `apps` |
| Host OS & Linode | `host` |

Edges require `from` and `to` ids that exist in `nodes`. Optional `label` and `dashed`. A node may also list `containers` (names) to attach rows that have no `nodeId`.

Standard node ids, used by the fallback map and by `docs/architecture-sample.json`:

| `nodeId` | What belongs there |
|---|---|
| `dns` | Linode DNS |
| `firewall` | Linode Cloud Firewall |
| `tailscale` | Tailscale |
| `proxy` | `coolify-proxy`, error pages |
| `coolify-core` | coolify, db, redis, sentinel |
| `steward` | steward-web, steward-pg |
| `office` | Agent Office |
| `fw-mcp` | fw-mcp-auth, firewalla-mcp |
| `observability` | otel-lgtm |
| `poc-auth` | oauth2-proxy |
| `poc-stack` | Jumpbox PoC containers |
| `host-os` | Ubuntu, sshd, `infra-sre-office-report.timer` |
| `linode-storage` | Block volumes, custom images |

### `watchlist[]`

`title` and `status` are required. `status` is exactly one of `Deferred`, `Needs Window`, `Check Later`, `Optional`, `Live` (matching is case-insensitive). Optional `priority` is `high`, `med`, `low`, or `info`. Optional `id` and `detail`.

## curl

Minimal post:

```bash
curl -sS -X POST "$OFFICE_URL/api/architecture" \
  -H "Authorization: Bearer $OFFICE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "capturedAt": "2026-12-12T22:20:00Z",
    "generatedBy": "infra-sre-office-report.py",
    "host": {
      "name": "coolify-host",
      "plan": "g6-standard-4",
      "ram": { "totalMiB": 7941, "usedMiB": 3041 }
    },
    "budget": { "monthlyUsd": 100 },
    "costs": [{ "label": "coolify-host", "monthlyUsd": 48 }],
    "containers": [
      { "name": "coolify", "stack": "Coolify Core", "status": "healthy", "ramMiB": 201, "capMiB": null, "nodeId": "coolify-core" }
    ],
    "certs": [
      { "name": "coolify.scottchapman.us", "kind": "letsencrypt", "notAfter": "2027-02-17T22:48:00Z", "autoRenew": true }
    ],
    "watchlist": [
      { "title": "Reboot pending on coolify-host", "status": "Needs Window", "priority": "med" }
    ]
  }'
```

The full coolify-host payload (25 containers, certs, topology, and watchlist) is `docs/architecture-sample.json`:

```bash
curl -sS -X POST "$OFFICE_URL/api/architecture" \
  -H "Authorization: Bearer $OFFICE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @docs/architecture-sample.json
```

Read it back:

```bash
curl -sS "$OFFICE_URL/api/architecture"
```

Before the first post, the Architecture button opens an empty state that names `POST /api/architecture`. Charts render only after a snapshot is stored.

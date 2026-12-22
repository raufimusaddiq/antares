# Deploying Antares

The Antares env file (ANTARES_ENV_FILE) must set ANTARES_MODELS_URL, the full model catalogue URL ending in /v1/models; it is required.

| Path | Mode | Owner |
|---|---|---|
| `/opt/antares`, `/opt/antares/bin` | `755` | `root:root` |

## 3. Provisioner

Service user: `antares-prov`. Env: `PROVISIONER_HEALTH_URL`.
`GET /health` returns `{"status":"ok","revision":"<vcs.revision>","modified":false}`.

```sh
git checkout --detach $ANTARES_TAG && git clean -fdx
cd tools/nouride-provisioner && go build -o /tmp/nouride-provisioner .
systemctl stop nouride-provisioner
install -m 0755 -o root -g root /tmp/nouride-provisioner /opt/antares/bin/nouride-provisioner
systemctl start nouride-provisioner
deploy/verify-helper-revision.sh <sha>
```

## Media MCP

`tools/media-mcp` reads its configuration from `MEDIA_MCP_ENV_FILE`. Required: `MEDIA_MCP_TOKEN_SECRET`,
`MEDIA_MCP_INTERNAL_TOKEN`, `MEDIA_MCP_UPSTREAM_BASE_URL`, `MEDIA_MCP_UPSTREAM_API_KEY`. Optional:
`MEDIA_MCP_ADDR` (`:8760`), `MEDIA_MCP_DATA_DIR` (`/data`). There is no model setting: each
job takes the cheapest image or video model on Kenari's list, read at most once an hour. Per-tenant generation limits:

| Variable | Default | Meaning |
|---|---|---|
| `MEDIA_MCP_DAILY_IMAGES` | `0` | Accepted images per tenant per UTC day; `0` means no limit |
| `MEDIA_MCP_DAILY_VIDEOS` | `0` | Accepted videos per tenant per UTC day; `0` means no limit |
| `MEDIA_MCP_DAILY_IDR` | `0` | Rupiah per tenant per UTC day, from the provider's list prices; `0` means no limit. With a limit set, a video whose cost cannot be worked out is not started |

Limits and per-tenant usage live in `<MEDIA_MCP_DATA_DIR>/<slug>/.usage.json` and are removed with the tenant bucket.
Each tenant may run one image and one video at a time.

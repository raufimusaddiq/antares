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
job takes the cheapest image model or the video model with the lowest price for the clip on Kenari's list. The list is
read again after 5 minutes. If that fails it is retried each minute, and a list read more than 15 minutes ago is no
longer used. Per-tenant generation limits:

| Variable | Default | Meaning |
|---|---|---|
| `MEDIA_MCP_DAILY_IMAGES` | `0` | Accepted images per tenant per UTC day; `0` means no limit |
| `MEDIA_MCP_DAILY_VIDEOS` | `0` | Accepted videos per tenant per UTC day; `0` means no limit |
| `MEDIA_MCP_DAILY_IDR` | `0` | Rupiah per tenant per UTC day, from the provider's list prices; `0` means no limit. With a limit set, a video whose cost cannot be worked out is not started |

An image or video creation whose outcome is unclear (a transport failure after sending, or status 408, 502, 504, 520-524) counts toward these limits; clear refusals do not.
Limits and per-tenant usage live in `<MEDIA_MCP_DATA_DIR>/<slug>/.usage.json` and are removed with the tenant bucket.
Each tenant may run one image and one video at a time.

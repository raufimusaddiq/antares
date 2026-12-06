# Deploying Antares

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

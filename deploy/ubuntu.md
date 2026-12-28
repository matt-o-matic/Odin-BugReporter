# Install or move BugReporter on Ubuntu

Start with the [Azure](azure.md) or [AWS](aws.md) guide. Continue here once you have a **dedicated Ubuntu 24.04 x86-64 VM**, a verified SSH target, a static address, and an identified data disk. These are first-install steps for an empty VM. Commands run in Bash on the **new VM** unless labeled otherwise. Run one block at a time and stop on errors.

| Situation | Path |
| --- | --- |
| New installation | Complete steps 1–3, skip step 4, then complete steps 5–6. |
| Existing installation | Prepare steps 1–3 while the old host runs. Schedule downtime for steps 4–6. Preserve the hostname and run the same application revision for the move. |
| Restoring a cloud snapshot | Start with the [restore drill](#restore-drill). Never format a restored disk. |

Keep the source host, destination, and workstation distinct. Keep inbound HTTPS limited to your test IP until verification passes. The service must stay stopped on the destination until its data, credentials, and DNS are ready. [Startup](../backend/src/server.js) runs retention and resumes pending work, including email and webhooks, even without browser traffic.

## 1. Mount the persistent disk

Check the disk identity using the provider guide. For this layout use a whole, dedicated disk with ext4. Set `DATA_DEVICE` to the verified device, or the existing filesystem partition on a recovery disk.

```bash
read -r -p 'Verified data device path: ' DATA_DEVICE
lsblk -p -o NAME,SIZE,TYPE,FSTYPE,UUID,MOUNTPOINTS "$DATA_DEVICE"
sudo wipefs --no-act "$DATA_DEVICE"
```

**Only for a brand-new, empty disk.** Formatting destroys existing data. Confirm the provider ID, size, and absence of partitions, signatures, and mounts. Skip this command entirely for any disk containing data.

```bash
sudo mkfs.ext4 -L bugreporter "$DATA_DEVICE"
```

Mount by filesystem UUID. Before adding the entry, verify that the path is empty and there is no entry for this mount or UUID in `/etc/fstab`. If one exists, inspect it instead of appending another. The following block is for a new mount.

```bash
(
  set -euo pipefail
  data=/var/lib/bugreporter
  uuid=$(sudo blkid -s UUID -o value "$DATA_DEVICE")
  test -n "$uuid"
  test "$(sudo blkid -s TYPE -o value "$DATA_DEVICE")" = ext4
  if mountpoint -q "$data" || sudo grep -Fq -e "$uuid" -e "$data" /etc/fstab; then exit 1; fi
  if ! sudo test -d "$data"; then sudo install -d -m 0700 "$data"; fi
  contents=$(sudo ls -A "$data")
  test -z "$contents"
  sudo cp -p /etc/fstab "/etc/fstab.before-bugreporter-$(date +%s)"
  printf 'UUID=%s %s ext4 defaults,nofail 0 2\n' "$uuid" "$data" | sudo tee -a /etc/fstab
  sudo systemctl daemon-reload
  sudo mount "$data"
  findmnt --mountpoint "$data" -o SOURCE,UUID,TARGET,FSTYPE
)
```

Match the mounted UUID to the intended disk. `nofail` allows the VM to boot for repairs if the disk goes missing. Step 3 separately requires the mount before the app can start.

## 2. Install Node.js and build a release

On your **workstation**, in a clean checkout, select the reviewed commit you want to run. For a migration, check out the revision running on the source first. Confirm that `TARGET` is the new host from the cloud guide. The archive contains committed files only. GitHub credentials and Git history stay off the VM.

```bash
(
  set -euo pipefail
  test -z "$(git status --porcelain)"
  rev=$(git rev-parse HEAD)
  printf 'Release %s\n' "$rev"
  git archive --format=tar "$rev" | ssh "$TARGET" "umask 077; cat > bugreporter-$rev.tar"
)
```

On the **new VM**, install the prerequisites and create a service account without interactive login.

```bash
sudo apt-get update
sudo apt-get install -y apache2 certbot ca-certificates curl gpgv xz-utils sqlite3
sudo useradd --system --user-group --home-dir /var/lib/bugreporter --no-create-home --shell /usr/sbin/nologin bugreporter
sudo install -d -m 0755 /opt/bugreporter/releases /opt/bugreporter/runtime/node
```

The repository requires [Node.js 24.x](../package.json). This selects the current Linux x64 build from the [24.x release directory](https://nodejs.org/dist/latest-v24.x/) and verifies the [signed checksums](https://github.com/nodejs/node#verifying-binaries). Record the resulting version with the commit ID.

```bash
(
  set -euo pipefail
  tmp=$(mktemp -d)
  cd "$tmp"
  base=https://nodejs.org/dist/latest-v24.x
  curl -fsSL https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx -o nodejs.kbx
  curl -fsSL "$base/SHASUMS256.txt.asc" -o SHASUMS256.txt.asc
  gpgv --keyring "$PWD/nodejs.kbx" --output SHASUMS256.txt < SHASUMS256.txt.asc
  archive=$(awk '$2 ~ /^node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$/ {print $2}' SHASUMS256.txt)
  test -n "$archive"
  curl -fsSL "$base/$archive" -o "$archive"
  awk -v file="$archive" '$2 == file' SHASUMS256.txt > archive.sha256
  sha256sum -c archive.sha256
  sudo tar -xJf "$archive" --strip-components=1 --no-same-owner -C /opt/bugreporter/runtime/node
  /opt/bugreporter/runtime/node/bin/node --version
)
```

Build as the SSH user. Keep development dependencies available for Vite and esbuild. The [bootstrap script](../tools/run.mjs) installs all three packages from their lockfiles. Set production mode only for the running service.

```bash
read -r -p 'Full release commit from the workstation: ' REV
(
  set -euo pipefail
  [[ "$REV" =~ ^[0-9a-f]{40}$ ]]
  export PATH="/opt/bugreporter/runtime/node/bin:$PATH"
  build=$(mktemp -d)
  release="/opt/bugreporter/releases/$REV"
  test ! -e "$release"
  test ! -e /opt/bugreporter/current
  tar -xf "$HOME/bugreporter-$REV.tar" -C "$build"
  cd "$build"
  npm run bootstrap
  npm run build
  test -s frontend/dist/index.html
  test -s widget/dist/widget.js
  sudo cp -a "$build" "$release"
  sudo chown -R root:bugreporter "$release"
  sudo chmod -R u=rwX,g=rX,o= "$release"
  sudo ln -s "$release" /opt/bugreporter/current
)
```

## 3. Prepare configuration and systemd

Install the [environment template](../backend/.env.example) once. Never overwrite an existing service environment. Enter values with a private editor or provision this file through your secret manager. Keep credentials out of Git, cloud user data, shell history, and logs.

```bash
sudo install -d -m 0700 /etc/bugreporter
sudo test ! -e /etc/bugreporter/service.env &&
  sudo install -m 0600 /opt/bugreporter/current/backend/.env.example /etc/bugreporter/service.env
sudoedit /etc/bugreporter/service.env
```

- Set `NODE_ENV=production`, `BUGREPORTER_FIXTURE_MODE=false`, `HOST=127.0.0.1`, `PORT=4320`, and `BUGREPORTER_DATA_DIR=/var/lib/bugreporter`.
- Set `BUGREPORTER_ORIGIN` to your public HTTPS origin without a trailing slash. Set `ODIN_URL`, `ODIN_CLIENT_ID`, and `ODIN_CLIENT_SECRET`. Register the exact callback `https://reports.example.com/api/auth/odin/callback` with your hostname, `projects.read`, and the project allowlist in [Odin](../integrations/odin/README.md#application-registration). Confirm an assigned member and the mail worker are available.
- **Fresh install.** Leaving `BUGREPORTER_STORAGE_KEY` unset generates `encryption.key` on the disk at first start. For a managed key, use a base64-encoded 32-byte value. The [optional project file](../backend/projects.example.json) seeds an empty project registry only.
- **Migration.** Recreate the source settings privately. If it uses `BUGREPORTER_STORAGE_KEY`, supply the exact same value. Otherwise restore its `encryption.key` in step 4. A new key cannot decrypt existing records. Preserve any [FaultLine](../docs/website-bug-reporter/faultline.md#setup), [MCP](../docs/website-bug-reporter/mcp.md#configuration), ticket sync, email, and metadata settings that are in use.

If the hostname changes, prepare the new Odin callback, widget `src` and `data-service`, website CSP, FaultLine reporting origin, and MCP clients. Coordinate their switch with DNS. Keep a plan for links already emailed to reporters. Clients may need to reconnect.

Install the [service](bugreporter.service) and a [systemd mount dependency](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html#RequiresMountsFor=). The unit's writable path must match the mounted data directory. Leave it stopped.

```bash
sudo install -m 0644 /opt/bugreporter/current/deploy/bugreporter.service /etc/systemd/system/
sudo install -d /etc/systemd/system/bugreporter.service.d
sudo tee /etc/systemd/system/bugreporter.service.d/storage.conf >/dev/null <<'UNIT'
[Unit]
RequiresMountsFor=/var/lib/bugreporter
ConditionPathIsMountPoint=/var/lib/bugreporter
UNIT
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/bugreporter.service
```

## 4. Move an existing installation

**Skip for a new installation.** Check the actual source data path and service name. These examples assume `bugreporter.service` on Linux and `/var/lib/bugreporter` on both hosts. The default without `BUGREPORTER_DATA_DIR` is `.local/backend` under the checkout. Never import demo data into production.

1. Verify an independent backup of the data, release, environment, and key. Record a known report with a screenshot and attachment, the report count, and the current DNS values. Stop new requests and drain active uploads.
2. On the **source**, stop the app and prevent a supervisor or automation from restarting it. Confirm it is inactive. Keep the source stopped until you decide which host is authoritative.

```bash
sudo systemctl stop bugreporter
sudo systemctl is-active bugreporter
sudo -u bugreporter sqlite3 'file:/var/lib/bugreporter/reporter.sqlite?mode=rw' \
  'PRAGMA query_only=ON; PRAGMA quick_check; SELECT count(*) FROM reports;'
```

Expect `inactive` (nonzero exit status), then `ok` and a count. The [SQLite connection mode](https://sqlite.org/uri.html) requires an existing file and lets SQLite manage WAL files. [Query-only mode](https://sqlite.org/pragma.html#pragma_query_only) prevents changes to the data during inspection.

Copy the **entire** stopped directory, including `reporter.sqlite`, any `-wal` and `-shm` files, `images/`, `attachments/`, converted documents, and the file-based key if used. SQLite's [WAL is part of the database state](https://sqlite.org/wal.html#the_wal_file). Copying only the main database can lose committed changes.

3. From your **workstation**, use an approved encrypted transfer. The example below relays a tar stream over two verified SSH connections. It assumes noninteractive sudo on both hosts and a new, empty destination filesystem. If unavailable, restore the same stopped backup through your normal secure transfer process. Keep the source unchanged. On failure, inspect the partial destination and retry into an empty disk.

```bash
export SOURCE=operator@192.0.2.30
(
  set -euo pipefail
  test "$SOURCE" != "$TARGET"
  ssh -T "$TARGET" '
    set -eu
    mountpoint -q /var/lib/bugreporter
    first=$(sudo -n find /var/lib/bugreporter -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit)
    test -z "$first"
  '
  ssh -T "$SOURCE" '
    sudo -n test -s /var/lib/bugreporter/reporter.sqlite &&
    sudo -n tar -C /var/lib/bugreporter --exclude=./lost+found -cf - .
  ' | ssh -T "$TARGET" '
    mountpoint -q /var/lib/bugreporter &&
    sudo -n tar -C /var/lib/bugreporter --no-same-owner --keep-old-files -xf -
  '
)
```

4. On the **new VM**, confirm the database passes the same check with the same report count. Verify the original key through your secret manager or compare the 32-byte `encryption.key` files privately. Do not start the app if a check fails.

```bash
sudo sqlite3 'file:/var/lib/bugreporter/reporter.sqlite?mode=rw' \
  'PRAGMA query_only=ON; PRAGMA quick_check; SELECT count(*) FROM reports;'
```

On **both stopped hosts**, compare the checksums below. This reads every image, attachment, and converted document. Allow time for that in the maintenance window. Both commands must exit successfully and print the same digest.

```bash
sudo bash -euo pipefail -c '
  cd /var/lib/bugreporter
  find images attachments -type f -print0 |
    LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum
'
```

## 5. Switch DNS and enable HTTPS

Set the **new VM** hostname variable to your reporting domain. Use a plain DNS hostname without a scheme, port, or path. Enable the [HTTP site](bugs-http.conf) first so [Certbot](https://eff-certbot.readthedocs.io/en/stable/using.html#webroot) can validate the domain. These steps assume a dedicated Apache instance.

```bash
export DOMAIN=reports.example.com
sudo a2enmod rewrite ssl headers proxy proxy_http
sudo install -d -m 0755 /var/www/bugreporter-acme
sudo sed "s/reporter\\.example\\.test/$DOMAIN/g" /opt/bugreporter/current/deploy/bugs-http.conf |
  sudo tee /etc/apache2/sites-available/bugs-http.conf >/dev/null
sudo a2dissite 000-default
sudo a2ensite bugs-http
sudo apache2ctl configtest && sudo systemctl restart apache2
```

Now point DNS to the new static public IP as described in the cloud guide. Confirm public resolution, including any AAAA records. Port 80 must be reachable for [HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge). On a move, allow for DNS propagation and certificate issuance in your downtime window. For a private endpoint use your organization's certificate process instead.

```bash
sudo certbot certonly --webroot -w /var/www/bugreporter-acme --cert-name "$DOMAIN" -d "$DOMAIN"
```

After issuance succeeds, install the [HTTPS site](bugs-https.conf) and [renewal hook](reload-apache-after-renewal.sh). A webroot-only installation may lack Certbot's Apache options file, so the local copy uses [IncludeOptional](https://httpd.apache.org/docs/2.4/mod/core.html#includeoptional). The proxy retains the host, reports HTTPS, and accepts the application's 80 MiB request envelope. Preserve that limit on any additional proxy. Route the whole origin, including widget files, OAuth, and `/.well-known/` paths.

```bash
sudo sed -e "s/reporter\\.example\\.test/$DOMAIN/g" -e 's/Include /IncludeOptional /' \
  /opt/bugreporter/current/deploy/bugs-https.conf |
  sudo tee /etc/apache2/sites-available/bugs-https.conf >/dev/null
sudo install -d /etc/letsencrypt/renewal-hooks/deploy
sudo sed "s/reporter\\.example\\.test/$DOMAIN/g" /opt/bugreporter/current/deploy/reload-apache-after-renewal.sh |
  sudo tee /etc/letsencrypt/renewal-hooks/deploy/bugreporter >/dev/null
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/bugreporter
sudo a2ensite bugs-https
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo systemctl enable --now certbot.timer
sudo certbot renew --dry-run
```

## 6. Start and verify

Confirm your mount and the expected disk UUID before setting ownership. The disk must be dedicated to BugReporter. Keep `lost+found` owned by root. For a migration, confirm once more that the old service is stopped. This is the point at which the destination can start changing state.

```bash
(
  set -euo pipefail
  data=/var/lib/bugreporter
  findmnt --mountpoint "$data" -o SOURCE,UUID,TARGET
  sudo chown bugreporter:bugreporter "$data"
  sudo chmod 0700 "$data"
  sudo find "$data" -mindepth 1 -maxdepth 1 ! -name lost+found -exec chown -R bugreporter:bugreporter {} +
  sudo systemctl enable --now bugreporter
)
sudo systemctl is-active bugreporter
curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:4320/api/health
curl -fsS http://127.0.0.1:4320/api/config
```

Expect `active`, `{"ok":true}`, and both `fixtureMode` and `fixtureEnabled` set to `false`. If the service fails, inspect `sudo journalctl -u bugreporter -n 50 --no-pager` privately. Check the mount, environment file, and permissions before restarting. A healthy process alone does not verify decryption or integrations.

From the **workstation** at the allowed IP, check the real hostname and certificate.

```bash
export DOMAIN=reports.example.com
curl -fsS "https://$DOMAIN/api/health"
curl -fsS "https://$DOMAIN/api/config"
curl -fsS "https://$DOMAIN/widget.js" -o /dev/null
```

1. Sign in through Odin. On a move, open the known report, screenshot, and attachment and check membership. On a new install, choose **Set up an Odin project** and [register a test site](../README.md#install-on-a-website).
2. Submit a synthetic report with a screenshot and file. Confirm inbox access and receipt delivery to a test mailbox. If enabled, verify FaultLine and MCP in a test project. Use a planned service restart to verify the report persists.
3. Open HTTPS to the intended audience and repeat the public checks. Restore the normal DNS TTL after the cutover settles. Verify backups and monitoring in the [Azure guide](azure.md#5-protect-and-recover-the-installation) or [AWS guide](aws.md#5-protect-and-recover-the-installation) before retiring the source.

## Rollback

- **Before the new service starts**, keep it stopped, restore the previous DNS and integration settings, restart the source, and repeat the checks. Cached DNS may delay recovery.
- **After the new service starts**, assume data has changed, even if nobody signed in. Block new requests, stop the destination, and preserve its data and key. Reconcile queued deliveries and any external actions. If the old host runs the same compatible release, transfer the latest complete state to a clean data location on it and verify it before restoring traffic. If compatibility is uncertain, keep writes paused and recover the matching release with its backup. Document and approve any loss of newer writes before reverting to an older snapshot. Never let two independent copies process the same queues.

## Restore drill

Attach the restored disk to a separate VM with no public traffic and outbound delivery blocked. Keep the service disabled while preparing it. Mount the existing filesystem without formatting. A snapshot can share a UUID with its source, so keep them on different machines. Recover the matching release, service settings, and original key. Repeat the offline database and evidence checks from step 4. If testing application startup, use a disposable copy with external integrations isolated. Never serve a rehearsal copy to real users. Record how long the restore took and when the recovered data was last current.

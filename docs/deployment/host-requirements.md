# Host requirements

`sixb deploy` ships releases to a server that already has what they need. It never runs as root and never installs anything: whatever prepares your servers, such as cloud-init, Terraform, Ansible or a person, provides these once.

| Requirement | Why |
| --- | --- |
| Ubuntu or Debian with systemd, on x64 or arm64, with `curl`, `unzip`, `tar`, `flock`, `setsid`, `sha256sum`, `ss` and GNU `stat` | Bun runs there, and the deploy uses those tools. |
| An account you can reach over SSH, not `root`, with lingering on (`loginctl enable-linger sixb`) | The deployment runs as that account, and lingering starts its services at boot. It's `sixb` unless `sixb.deploy.ts` sets [`user`](servers.md#the-ssh-target); these examples use `sixb`. |
| [Caddy](https://caddyserver.com) 2.7 or later, as described below | Caddy routes each domain to its service and gets its HTTPS certificate. |
| The project's settings: an [env token](environment-variables.md#deploy) at `~/<name>/env-token` (none for a source that reads with the server's own identity, such as a [Key Vault managed identity](environment-variables.md#read-with-the-servers-managed-identity)), or a `.env` at `~/<name>/shared/.env`, readable only by the account (mode 600) | A deploy pulls `.env` with the token, or links the `.env` you keep on the server. `<name>` is the deployment's `name`. |
| Outbound HTTPS to GitHub, the npm registry and your env source | A deploy downloads Bun and the dependencies. |
| Ports 80 and 443 open | Caddy answers on them, and Let's Encrypt checks them. |
| For a project that uses Playwright: Chromium's system libraries (`npx playwright install-deps chromium`, as root) | Playwright downloads its own browser, but not the libraries it needs. |

An account runs one deployment. Its web service listens on a loopback port, 3001 or 3011: each release starts on the one the live release doesn't use.

## Caddy

The Caddyfile imports the routes each deploy writes. We recommend keeping Caddy's admin API off `localhost:2019`, where any process on the server could change every route; the deploy doesn't use it:

```caddyfile
# /etc/caddy/Caddyfile
{
	admin unix//var/lib/caddy/admin.sock
}

import /etc/caddy/sixb.d/*.caddy
```

Each account writes its routes in a folder of its own: `/etc/caddy/sixb.d/sixb.caddy` holds one line, `import /etc/caddy/sixb.d/sixb/*.caddy`, and the `sixb` account owns `/etc/caddy/sixb.d/sixb/`. One sudoers entry lets it apply new routes, and nothing else:

```text
# /etc/sudoers.d/sixb
sixb ALL=(root) NOPASSWD: /usr/bin/systemctl reload caddy
```

## An account for previews

[Previews of git branches](servers.md#deploy-previews-of-git-branches) run as an account that runs
nothing else, on production's server or another. It needs what the table above asks for, with its own
Caddy folder and sudoers line, and:

- **Production's values**: an env token of its own at `~/<name>/env-token`, or a `.env` at
  `~/<name>/shared/.env`.
- **The right to cap memory and CPU**: systemd hands an account's services over with

  ```ini
  # /etc/systemd/system/user@<uid>.service.d/sixb.conf
  [Service]
  Delegate=cpu memory pids
  ```

  then `systemctl daemon-reload` and `systemctl restart user@<uid>.service`.
- **No way into production's account**: on one server, keep production's home closed to it
  (`chmod 700 /home/sixb`).

The account keeps a branch's code from production's files and processes, not from its values nor from
the server: it writes and reloads Caddy routes, as production's does, and shares the machine. Whoever
can push a branch that gets a preview runs code there, with production's values. When they must not
be able to disturb production, give the previews a server of their own.

`sixb deploy check` checks this account too, and prints the commands that set up what is missing.

## Example: cloud-init

This prepares a new Ubuntu server for a deployment named `shop`, run by the account `sixb`. Add your own access: an SSH key for `sixb`, or Tailscale SSH.

```yaml
#cloud-config
package_update: true
packages: [curl, unzip, ca-certificates, gnupg]

users:
  - default
  - name: sixb
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys: ["ssh-ed25519 AAAA… you@laptop"]

write_files:
  - path: /etc/sudoers.d/sixb
    permissions: "0440"
    content: "sixb ALL=(root) NOPASSWD: /usr/bin/systemctl reload caddy\n"
  - path: /etc/caddy/Caddyfile
    defer: true
    content: |
      {
      	admin unix//var/lib/caddy/admin.sock
      }

      import /etc/caddy/sixb.d/*.caddy
  - path: /etc/caddy/sixb.d/sixb.caddy
    defer: true
    content: "import /etc/caddy/sixb.d/sixb/*.caddy\n"

runcmd:
  - curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  - curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  - apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq -o Dpkg::Options::=--force-confold caddy
  - install -d -m 0755 -o sixb -g sixb /etc/caddy/sixb.d/sixb
  - loginctl enable-linger sixb
  - install -d -m 0700 -o sixb -g sixb /home/sixb/shop /home/sixb/shop/shared
  - systemctl restart caddy
```

Then put the project's settings on the server: its env token, or its `.env`. To run as another account, use its name throughout, and set it as `user` in `sixb.deploy.ts`.

## Check a server

```bash
bun sixb deploy check
```

It checks each requirement as the deploy account, changes nothing, and names what is missing. For what a command fixes, such as the Caddy folder, the sudoers line or lingering, it prints the commands to run once on the server as root, filled in for this account and deployment. It also says where each domain points. `sixb deploy` runs the same checks first, and stops before uploading anything when one fails.

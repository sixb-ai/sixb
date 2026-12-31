# Deploy from GitHub Actions

A workflow deploys on every push the same way you do from your laptop: it checks out the commit and runs `sixb deploy`. What it needs is a way to reach the server over SSH as the deploy account (`sixb`, unless `sixb.deploy.ts` sets `user`).

```yaml
# .github/workflows/deploy.yml
name: Deploy
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    # One deploy at a time: a push during a deploy waits for it.
    concurrency:
      group: deploy
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v4
        with:
          submodules: recursive
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
      # The job only reads sixb.deploy.ts and sends the commit; the server runs install scripts.
      - run: bun install --frozen-lockfile --ignore-scripts
      - name: Reach the server
        run: |
          install -d -m 700 ~/.ssh
          printf '%s\n' "$DEPLOY_SSH_KEY" > ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519
          printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > ~/.ssh/known_hosts
        env:
          DEPLOY_SSH_KEY: ${{ secrets.DEPLOY_SSH_KEY }}
          DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}
      - run: bun sixb deploy
```

Store two secrets in the repository's `production` environment:

| Secret | Value |
| --- | --- |
| `DEPLOY_SSH_KEY` | The private half of a key made for this workflow (`ssh-keygen -t ed25519 -N "" -f deploy`), whose public half is in the deploy account's `authorized_keys` on the server |
| `DEPLOY_KNOWN_HOSTS` | The server's host keys, from a connection you have checked: `ssh-keygen -F <host>` on your machine |

Pinning the host keys means the workflow deploys to your server and refuses anything else that answers at its address. To require an approval before each deploy, add required reviewers to the `production` environment.

## Previews of git branches

With [`previews`](servers.md#deploy-previews-of-git-branches) in `sixb.deploy.ts`, one workflow
deploys a preview on each push to a branch, and takes it down when the branch is deleted:

```yaml
# .github/workflows/previews.yml
name: Previews
on:
  push:
    branches-ignore: [main]
  delete:

# One at a time per branch: the last push is the one that ends up deployed.
concurrency:
  group: preview-${{ github.event_name == 'delete' && github.event.ref || github.ref_name }}

permissions:
  contents: read

jobs:
  preview:
    if: github.event_name == 'push' || github.event.ref_type == 'branch'
    runs-on: ubuntu-latest
    environment: previews
    env:
      BRANCH: ${{ github.event_name == 'delete' && github.event.ref || github.ref_name }}
      SIXB_API_URL: https://shop.example.com
      SIXB_API_TOKEN: ${{ secrets.SIXB_API_TOKEN }}
    steps:
      - uses: actions/checkout@v4
        with:
          submodules: recursive
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
      - run: bun install --frozen-lockfile --ignore-scripts
      - name: Reach the server
        run: |
          install -d -m 700 ~/.ssh
          printf '%s\n' "$PREVIEWS_SSH_KEY" > ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519
          printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > ~/.ssh/known_hosts
        env:
          PREVIEWS_SSH_KEY: ${{ secrets.PREVIEWS_SSH_KEY }}
          DEPLOY_KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}
      - if: github.event_name == 'push'
        run: bun sixb deploy --preview "$BRANCH"
      - if: github.event_name == 'delete'
        run: bun sixb deploy --destroy-preview "$BRANCH"
```

| Secret of the `previews` environment | Value |
| --- | --- |
| `SIXB_API_TOKEN` | A [service account](../auth/members.md#service-accounts-and-tokens)'s token, whose group may `can.manage(project.source)` |
| `PREVIEWS_SSH_KEY` | A key for the previews' account alone. Production's never belongs here: any branch can change what this workflow runs |
| `DEPLOY_KNOWN_HOSTS` | As above |

Whoever can push a branch can use these secrets, and its code reads
[production's values](branches.md#what-a-branch-runs-with) and the copy of production's data it runs
on: give push access to people trusted with them.

## Over Tailscale

When the server is reachable only over a tailnet, the job joins it instead of holding a key, and `host` in `sixb.deploy.ts` is the server's Tailscale name. With [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh) allowing the job's tag to log in as the deploy account, replace the "Reach the server" step:

```yaml
      - uses: tailscale/github-action@v3
        with:
          oauth-client-id: ${{ secrets.TS_OAUTH_CLIENT_ID }}
          oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}
          tags: tag:ci
      - name: Trust the server
        run: |
          install -d -m 700 ~/.ssh
          printf 'Host *.ts.net\n  StrictHostKeyChecking accept-new\n' >> ~/.ssh/config
```

## The desktop app

For a project with a [desktop app](../apps/desktop.md#distribute-it), let the workflow release it too. After a deploy, ask which systems have an older version than `package.json`, and pass that on:

```yaml
jobs:
  deploy:
    outputs:
      desktop: ${{ steps.desktop.outputs.platforms }}
    steps:
      # … the steps above, then:
      - id: desktop
        run: |
          platforms="$(bun sixb desktop status --json | bun -e 'const { platforms } = await Bun.stdin.json(); console.log(platforms.filter((p) => p.outdated).map((p) => p.platform).join(" "))')"
          echo "platforms=$platforms" >> "$GITHUB_OUTPUT"
```

Then release from a Mac, only when macOS is behind. A push that leaves the version alone starts no Mac runner:

```yaml
  desktop-mac:
    needs: deploy
    if: contains(needs.deploy.outputs.desktop, 'darwin')
    runs-on: macos-latest
    environment: production
    # One release at a time, so an older one can't finish last. Deploys don't wait for it.
    concurrency:
      group: desktop-mac
      cancel-in-progress: false
    timeout-minutes: 60 # Apple usually takes minutes to notarize.
    steps:
      # … the same checkout, setup-bun, install and "Reach the server" steps, then:
      - run: bun sixb desktop release
        env:
          APPLE_CERTIFICATE: ${{ secrets.APPLE_CERTIFICATE }}
          APPLE_CERTIFICATE_PASSWORD: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}
          APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}
          APPLE_API_KEY_ID: ${{ secrets.APPLE_API_KEY_ID }}
          APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}
```

Store the [Apple signing variables](../apps/desktop.md#signing) in the `production` environment. `APPLE_API_KEY` holds the key's contents, since the runner has no file to point at.

## The project's own variables

The workflow needs no secrets for them. With [a source](environment-variables.md#deploy), the server pulls `.env` itself, so the job never holds a value or a token.

## Environment variables in `sixb.deploy.ts`

When `sixb.deploy.ts` reads environment variables, set them for the job:

```yaml
jobs:
  deploy:
    env:
      SHOP_DEPLOY_HOST: 203.0.113.10
```

`sixb deploy status` shows each deploy as made by the GitHub user who pushed, through GitHub Actions.

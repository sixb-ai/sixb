# Starts a release on the server: takes the deploy lock, unpacks the upload into its release
# folder, installs Bun and the dependencies, then hands over to the release's own runner
# (server/release.ts), which still holds the lock. Runs detached from the SSH session, so a
# dropped connection never leaves half a deploy; the laptop follows its log.
#
# <folder> is the deployment's, from the account's home: <name>, or one inside it for a preview,
# which shares the lock and the settings of <name>.
#
# Usage: bootstrap.sh <name> <folder> <release-id> <project-path> <bun-version> <incoming> <plan>

set -euo pipefail
name=$1 folder=$2 release_id=$3 project_path=$4 bun_version=$5 incoming=$6 plan=$7

root="$HOME/$folder"
shared="$HOME/$name/shared"
release="$root/releases/$release_id"
project="$release/$project_path"
bun_dir="$HOME/.sixb/bun/$bun_version"
bun="$bun_dir/bun"

# Progress for the laptop, as RFC 7464 JSON text sequences; a release ends with its exit code.
event() { printf '\036{"step":"%s","status":"%s"}\n' "$1" "$2"; }
ended() {
  local code=$?
  # A release that failed only takes room, unless a migration it began has to end from there
  # (`MIGRATION_RUN_MARKER` in server/release.ts).
  if [ "$code" != 0 ] && [ -n "$unpacked" ] && ! live && [ ! -e "$project/.sixb/migration-run-started" ]; then
    rm -rf "$release" || true
  fi
  # Last, so it is what the laptop concludes with. Only a preview's deploy has limits of its own.
  if [ "$code" != 0 ] && [ "$folder" != "$name" ] && [ "$(killed)" -gt 0 ]; then
    echo "[SshTarget] The deploy ran out of memory: building this branch takes more than previews.limits.memory."
  fi
  printf '\036{"exit":%d}\n' "$code"
}
# `current` names what serves once a deploy ends. The live slot does as soon as the routes move, and
# its manifest (`ProcessManifest`) says which release it runs.
live() {
  local slot
  [ "$(readlink "$root/current" 2> /dev/null)" != "releases/$release_id" ] || return 0
  slot=$(cat "$root/deploy/live-slot" 2> /dev/null) || return 1
  grep -qF "/releases/$release_id" "$root/deploy/$slot.json" 2> /dev/null
}
# Processes the kernel killed for want of memory where this runs.
killed() {
  local events; events="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup 2> /dev/null)/memory.events"
  if [ -r "$events" ]; then awk '$1 == "oom_kill" { print $2 }' "$events"; else echo 0; fi
}
unpacked=""
trap ended EXIT
# Asked to stop, it would otherwise end with the code of what ran last, which may be 0.
trap 'exit 143' TERM
# `systemctl --user` finds the account's systemd through this; SSH sessions usually set it.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

# Previews of several branches wait in line for one server: longer than a deployment for its own.
if [ "$folder" = "$name" ]; then wait_minutes=10; else wait_minutes=30; fi
exec 9> "$HOME/$name/deploy/lock"
if ! flock -n 9; then
  echo "Waiting for another deploy or script run of $name to finish…"
  if ! flock -w $((wait_minutes * 60)) 9; then
    echo "Another deploy or script run of $name has held its lock for $wait_minutes minutes." >&2
    exit 1
  fi
fi

event "Prepare release" "running"
# Unpacking replaces the folder, so it must never be the one that serves.
if live; then
  echo "Release $release_id is the live one. Deploy again to make a new release." >&2
  exit 1
fi
rm -rf "$release"
unpacked=1
mkdir -p "$release" "$shared"
(cd "$incoming" && tar -c -f - --exclude=.env .) | (cd "$release" && tar -x -f -)
chmod 755 "$release"
mkdir -p "$project"
# A deployment from before releases kept its `.env` in its code folder.
if [ ! -L "$root/code" ] && [ -f "$root/code/$project_path/.env" ] && [ ! -f "$shared/.env" ]; then
  cp -p "$root/code/$project_path/.env" "$shared/.env"
  chmod 600 "$shared/.env"
fi
rm -rf "$incoming"
# Uploads and logs of deploys long gone.
find "$root/deploy/incoming" "$root/deploy/runs" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2> /dev/null || true
event "Prepare release" "done"

event "Install Bun $bun_version" "running"
if [ ! -x "$bun" ]; then
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=aarch64 ;;
    *) echo "Bun has no Linux build for $(uname -m)." >&2; exit 1 ;;
  esac
  # Bun's default x64 build needs AVX2; older CPUs take the baseline build.
  if [ "$arch" = x64 ] && ! grep -q avx2 /proc/cpuinfo; then arch=x64-baseline; fi
  asset="bun-linux-$arch"
  url="https://github.com/oven-sh/bun/releases/download/bun-v$bun_version"
  download="$(mktemp -d)"
  curl -fsSL --retry 3 -o "$download/$asset.zip" "$url/$asset.zip"
  curl -fsSL --retry 3 -o "$download/SHASUMS256.txt" "$url/SHASUMS256.txt"
  (cd "$download" && grep " $asset.zip\$" SHASUMS256.txt | sha256sum -c --quiet -)
  unzip -q "$download/$asset.zip" -d "$download"
  mkdir -p "$bun_dir"
  mv "$download/$asset/bun" "$bun"
  rm -rf "$download"
fi
# Dependency lifecycle scripts call `node`; with none installed, Bun runs them.
command -v node > /dev/null || ln -sf "$bun" "$bun_dir/node"
"$bun" --version
event "Install Bun $bun_version" "done"

event "Install dependencies" "running"
cd "$project"
PATH="$bun_dir:$PATH" "$bun" install --frozen-lockfile --backend=hardlink
# The release runs the project's `@sixb/sixb` package, not whatever links `.bin/sixb`: `@sixb/cli` does too.
if [ ! -e node_modules/@sixb/sixb/package.json ]; then
  echo "@sixb/sixb is not installed. Add it to the project's dependencies." >&2
  exit 1
fi
if [ ! -e node_modules/.bin/sixb-deploy-ssh ]; then
  echo "@sixb/deploy-ssh is not installed. Add it to the project's dependencies." >&2
  exit 1
fi
if [ ! -e node_modules/@sixb/deploy-ssh/src/server/release.ts ]; then
  echo "This commit's @sixb/deploy-ssh is older than this sixb, which needs its release runner. Upgrade it, or deploy the commit with its own sixb." >&2
  exit 1
fi
event "Install dependencies" "done"

"$bun" "node_modules/.bin/sixb-deploy-ssh" release "$plan"

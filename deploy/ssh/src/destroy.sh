# Takes a branch's preview off the server: its routes, its processes, then its files. Running it
# again finishes one that was cut short.
#
# Usage: destroy.sh <name> <namespace>

set -euo pipefail
# Both name what is deleted: never empty.
name=${1:?} namespace=${2:?}

root="$HOME/$name/previews/$namespace"
unit="sixb-$name--$namespace"
units="$HOME/.config/systemd/user"
template="$units/$unit@.service"
routes="/etc/caddy/sixb.d/$(id -un)/$name--$namespace.caddy"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

[ -d "$HOME/$name/deploy" ] || exit 0

# The lock previews deploy under: a deploy of this one ends first.
exec 9> "$HOME/$name/deploy/lock"
if ! flock -w 1800 9; then
  echo "A deploy of a preview of $name has held its lock for 30 minutes." >&2
  exit 1
fi

# Until its folder goes: one cut short may have removed the routes, and Caddy still serve them.
if [ -e "$routes" ] || [ -e "$root" ]; then
  rm -f "$routes"
  sudo -n /usr/bin/systemctl reload caddy
fi

if [ -e "$template" ]; then
  for slot in blue green; do
    systemctl --user disable "$unit@$slot.service" 2> /dev/null || true
    # Asked to stop, it no longer restarts what is killed: nothing it does is kept.
    systemctl --user stop --no-block "$unit@$slot.service"
    systemctl --user kill --signal=SIGKILL "$unit@$slot.service" 2> /dev/null || true
    systemctl --user stop "$unit@$slot.service"
  done
  rm -rf "$template" "$units/$unit@blue.service.d" "$units/$unit@green.service.d"
  systemctl --user daemon-reload
  # The kill left the slots marked failed, in a list that outlives their unit.
  systemctl --user reset-failed "$unit@*.service"
fi

rm -rf "$root"

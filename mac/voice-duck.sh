#!/bin/sh
# Lower the macOS playback volume while recording, then restore it on stop,
# EOF, or when the DSH host exits. Uses only the built-in osascript command.
LEVEL="${1:-0.15}"
OSA_BIN="${OSA_BIN:-/usr/bin/osascript}"

original=$("$OSA_BIN" -e 'output volume of (get volume settings)' 2>/dev/null) || {
  printf '{"event":"error","message":"Could not read the macOS output volume"}\n'
  exit 1
}

case "$original" in
  ''|*[!0-9]*)
    printf '{"event":"error","message":"macOS returned an invalid output volume"}\n'
    exit 1
    ;;
esac

muted=$("$OSA_BIN" -e 'output muted of (get volume settings)' 2>/dev/null) || muted=false
target="$original"
changed=false

# Already muted or already at the minimum remains untouched. Otherwise round to
# the nearest integer percent and never amplify above the original level.
if [ "$muted" != "true" ] && [ "$original" -gt 1 ]; then
  target=$(awk -v o="$original" -v f="$LEVEL" 'BEGIN {
    t = int(o * f + 0.5);
    if (t < 1) t = 1;
    if (t > o) t = o;
    printf "%d", t;
  }')
  if [ "$target" -lt "$original" ]; then
    if "$OSA_BIN" -e "set volume output volume $target" >/dev/null 2>&1; then
      changed=true
    else
      printf '{"event":"error","message":"Could not lower the macOS output volume"}\n'
      exit 1
    fi
  fi
fi

printf '{"event":"ducked","original":%s,"target":%s,"changed":%s}\n' "$original" "$target" "$changed"

restore() {
  if [ "$changed" = "true" ]; then
    if "$OSA_BIN" -e "set volume output volume $original" >/dev/null 2>&1; then
      printf '{"event":"restored","original":%s}\n' "$original"
    else
      printf '{"event":"error","message":"Could not restore the macOS output volume"}\n'
    fi
  else
    printf '{"event":"restored","original":%s}\n' "$original"
  fi
}
trap 'restore' EXIT

# EOF is the normal crash-safety path: if the DSH host disappears, its end of
# the pipe closes and this read loop exits, running the restore trap.
while IFS= read -r line; do
  case "$line" in
    restore|stop|quit) break ;;
  esac
done
exit 0

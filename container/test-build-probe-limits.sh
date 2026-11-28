#!/usr/bin/env bash
# Execute the actual build driver without starting Docker or sending traffic.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export DOCKER_TRACE="$tmp/trace"
cat > "$tmp/fake-runtime" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  build) echo build >> "$DOCKER_TRACE" ;;
  run)
    shift
    # Each cap must appear once and before the image/entrypoint arguments.
    expected=(--rm --memory=2g --memory-swap=2g --pids-limit=512 --network none)
    for arg in "${expected[@]}"; do
      if [[ "${1:-}" != "$arg" ]]; then
        printf 'probe option missing or misplaced: expected %s, got %s\n' "$arg" "${1:-<none>}" >&2
        exit 31
      fi
      shift
    done
    case "${1:-}" in
      --user)
        [[ "$2" == 12345:12345 && "$3" == -e && "$4" == HOME=/home/node ]]
        shift 4 ;;
    esac
    [[ "$1" == --entrypoint && "$2" == sh && "$3" == *:fixture && ( "$4" == -c || "$4" == -lc ) ]]
    echo probe >> "$DOCKER_TRACE"
    ;;
  *) exit 99 ;;
esac
FAKE
chmod +x "$tmp/fake-runtime"
CONTAINER_RUNTIME="$tmp/fake-runtime" INSTALL_CJK_FONTS=false bash "$here/build.sh" fixture >"$tmp/stdout"
diff -u <(printf 'build\nprobe\nprobe\nprobe\nprobe\n') "$DOCKER_TRACE"
grep -Fq "run -i --memory=2g --memory-swap=2g --pids-limit=512 " "$tmp/stdout"
echo "PASS: four offline probes and the interactive example declare all limits"

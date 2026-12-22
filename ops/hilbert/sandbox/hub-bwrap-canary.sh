#!/bin/bash -p
# ExecReload, never a model-visible route. Refuse a shell, an out-of-unit run,
# an unpinned binary, or missing delegation; there is no fallback execution.
set -euo pipefail
export PATH=/usr/bin:/bin LC_ALL=C
trap 'rc=$?; if ((rc)); then echo SANDBOX_UNAVAILABLE >&2; fi' EXIT
[[ $# == 0 && $UID != 0 ]]
grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
bw=/usr/bin/bwrap
[[ -x $bw && ! -L $bw && ! -u $bw && ! -g $bw && $(stat -c %u:%a "$bw") == 0:755 ]]
policy=$PWD/ops/hilbert/sandbox/hub-helper-policy.json
pin=$(awk -F '"' '/"bwrap_sha256"/ {print $4}' "$policy")
[[ $pin =~ ^[0-9a-f]{64}$ && $(sha256sum "$bw") == "$pin  $bw" ]]
[[ $(</proc/sys/user/max_user_namespaces) -gt 0 ]]
[[ ! -e /proc/sys/kernel/unprivileged_userns_clone || $(</proc/sys/kernel/unprivileged_userns_clone) == 1 ]]
[[ $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) -ge 786432 ]]
path=$(cut -d: -f3 /proc/self/cgroup)
[[ $path == */hilbert.slice/hilbert-prod.service/.control || $path == */hilbert.slice/hilbert-prod.service/main ]]
parent=/sys/fs/cgroup/${path%/*}
[[ $(<"$parent/memory.max") == 251658240 && $(<"$parent/memory.current") -le 218103808 ]]
group=$parent/ro-canary
printf '+memory\n' > "$parent/cgroup.subtree_control"
mkdir "$group"
trap 'rc=$?; rmdir "$group" || rc=1; if ((rc)); then echo SANDBOX_UNAVAILABLE >&2; fi; exit "$rc"' EXIT
printf '33554432\n' > "$group/memory.max"
printf '0\n' > "$group/memory.swap.max"
result=$(
  echo "$BASHPID" > "$group/cgroup.procs" || exit 1
  exec </dev/null
  exec env -i /usr/bin/timeout -s KILL 5 "$bw" --die-with-parent --new-session \
    --unshare-user --unshare-pid --unshare-net --unshare-ipc --unshare-uts --disable-userns \
    --clearenv --cap-drop ALL --ro-bind "$PWD/bin/hub-ro-probe" /probe --ro-bind "$policy" /input \
    --proc /proc --dev /dev --size 4194304 --tmpfs /tmp --remount-ro / -- /probe
)
[[ $result == 'RO_OK CREDENTIAL_DENIED WRITE_DENIED EGRESS_DENIED UNKNOWN_DENIED' ]]
peak=$(<"$group/memory.peak")
(( peak > 0 && peak <= 33554432 ))
printf '%s child_peak=%d\n' "$result" "$peak"

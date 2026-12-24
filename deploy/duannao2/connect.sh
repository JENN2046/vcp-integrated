#!/bin/bash
set -euo pipefail
here=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
sock="$HOME/.ssh/duannao2-core.sock"
ssh_opts=(-F "$HOME/.ssh/config" -S "$sock" -o BatchMode=yes -o ConnectTimeout=9)
if [[ ${1:-} = stop ]]; then exec ssh "${ssh_opts[@]}" -O exit duannao2; fi
expected=$(<"$here/host/hostname")
if ! ssh "${ssh_opts[@]}" -O check duannao2 2>/dev/null; then
  ssh "${ssh_opts[@]}" -M -fNT -o ExitOnForwardFailure=yes -o ServerAliveInterval=25 -o ServerAliveCountMax=3 -L 127.0.0.2:16005:127.0.0.1:26005 -L 127.0.0.2:16006:127.0.0.1:26006 duannao2
fi
test "$(ssh "${ssh_opts[@]}" duannao2 'hostname; id -un')" = "$expected"$'\nadmin'
curl --noproxy '*' --max-time 8 -fsS -o /dev/null -w 'login HTTP %{http_code}\n' http://127.0.0.2:16006/AdminPanel/login.html
echo http://127.0.0.2:16006/AdminPanel/

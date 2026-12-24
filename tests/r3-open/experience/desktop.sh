#!/usr/bin/env bash
# Inside the independent user guest. Do not inherit signing or QA environments.
set -euo pipefail
umask 077
[[ $(hostname) = r3-experience && $(id -un) = jenn && $(id -u) = 1741 ]]
export DISPLAY=:82 XAUTHORITY=/run/user/1741/desktop.auth
base=/srv/r3data/private/product
sock=/run/user/1741/desktop.sock
case ${1:-} in
 screen)
    if ! systemctl --user -q is-active r3-display; then
        touch "$XAUTHORITY"
        printf 'add :82 . %s\n' "$(mcookie)" | xauth -f "$XAUTHORITY" -q
        systemd-run --user --quiet --collect -u r3-display /usr/bin/Xtigervnc :82 -geometry 1440x950 -depth 24 \
            -desktop 'Nobao R3' -rfbport -1 -rfbunixpath "$sock" -rfbunixmode 0600 -SecurityTypes None \
            -noclipboard -SendCutText=0 -AcceptCutText=0 -SendPrimary=0 -SetPrimary=0 -AllowOverride=desktop \
            -auth "$XAUTHORITY" -nolisten tcp
    fi
    for n in {1..50}; do if [[ -S $sock ]] && xdpyinfo >/dev/null 2>&1; then break;fi; sleep .2; done
    [[ -S $sock && $(stat -c %a "$sock") = 600 ]]
    opts=(--user --quiet --collect --setenv=DISPLAY="$DISPLAY" --setenv=XAUTHORITY="$XAUTHORITY")
    systemctl --user -q is-active r3-wm || systemd-run "${opts[@]}" -u r3-wm /usr/bin/openbox
    systemctl --user -q is-active r3-pinyin || systemd-run "${opts[@]}" -u r3-pinyin /usr/bin/fcitx5
    ;;
 start)
    test -S /run/user/1741/cold3-model.sock
    test -f "$base/.cold3"
    setsid -f "$base/current/product.sh" start </dev/null >>"$base/state/launcher.log" 2>&1
    ;;
 editor)
    systemd-run --user --quiet --collect --setenv=DISPLAY="$DISPLAY" --setenv=XAUTHORITY="$XAUTHORITY" \
      --setenv=GTK_IM_MODULE=fcitx --setenv=XMODIFIERS=@im=fcitx /usr/bin/mousepad
    ;;
 status|stop) exec "$base/current/product.sh" "$1" ;;
 idle)
    test ! -S "$base/state/runtime/control.sock"
    for lock in "$base/state/runtime/launcher.lock" "$base/state/host/lock"; do
        if [[ -f $lock ]]; then flock -n "$lock" true; fi
    done
    if pgrep -u 1741 -x mousepad >/dev/null; then echo '请先保存并关闭来宾记事本。' >&2; exit 1; fi
    ;;
 *) exit 2 ;;
esac

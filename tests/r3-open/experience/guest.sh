#!/usr/bin/env bash
# This isolated Ubuntu guest has no remote desktop listener. All paths are private.
set -euo pipefail
umask 077
ulimit -c 0
root=/home/jenn/.local/share/r3-open-1217-experience
disk="$root/volumes"
[[ "$root" = "$(realpath -e "$root")" && -O "$root" && $(stat -c %a "$root") = 700 ]]
cd "$root"
image=resolute-server-cloudimg-amd64.img
case ${1:-} in
 prepare)
    [[ ! -e "$disk" && "$disk" = /* && ! -e os.qcow2 ]]
    gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
    grep -F "*$image" SHA256SUMS | sha256sum -c -
    qemu-img create -f qcow2 -F qcow2 -b "$root/$image" os.qcow2 16G
    cp /usr/share/OVMF/OVMF_VARS_4M.fd nvram.fd
    ssh-keygen -q -t ed25519 -N '' -f jenn-key
    ssh-keygen -q -t ed25519 -N '' -f provision-key
    mkdir -m700 "$disk"
    test "$(stat -fc %T "$disk")" != tmpfs
    for name in data anchor; do
        size=18G; [[ $name != anchor ]] || size=384M
        # Never format a device. Only touch a newly created regular image.
        f="$disk/$name.raw"
        ( set -C; : > "$f" )
        [[ -f $f && ! -L $f && ! -s $f ]]
        truncate -s "$size" "$f"
        mkfs.ext4 -q -m 0 -E lazy_itable_init=1,lazy_journal_init=1 -L "R3${name^^}" "$f"
    done
    cat >user-data <<YAML
#cloud-config
hostname: r3-experience
ssh_pwauth: false
disable_root: true
users:
  - name: jenn
    uid: 1741
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat jenn-key.pub)
  - name: provision
    uid: 1742
    shell: /bin/bash
    lock_passwd: true
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    ssh_authorized_keys:
      - $(cat provision-key.pub)
mounts:
  - [ "UUID=$(blkid -p -s UUID -o value "$disk/data.raw")", /srv/r3data, ext4, "defaults,noatime,discard", "0", "2" ]
  - [ "UUID=$(blkid -p -s UUID -o value "$disk/anchor.raw")", /srv/r3anchor, ext4, "defaults,noatime,discard", "0", "2" ]
runcmd:
  - |
    set -eu
    for v in /srv/r3data /srv/r3anchor; do
      mountpoint -q "\$v"
      chmod 755 "\$v"
      install -d -o jenn -g jenn -m 700 "\$v/private"
    done
    loginctl enable-linger jenn
    echo "R3KEY \$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" > /dev/ttyS0
YAML
    printf 'instance-id: r3-open-%s\nlocal-hostname: r3-experience\n' "$(cat /proc/sys/kernel/random/uuid)" >meta-data
    cat >network.yaml <<YAML
version: 2
ethernets:
  local:
    match:
      macaddress: "52:54:00:04:37:61"
    addresses: [10.0.2.15/24]
    optional: true
    dhcp4: false
    dhcp6: false
    accept-ra: false
YAML
    cloud-localds --network-config=network.yaml seed.img user-data meta-data
    ;;
 start)
    [[ ! -e guest.pid && -f "$disk/data.raw" && -f "$disk/anchor.raw" ]]
    port=$(python3 -c 'import socket
with socket.socket() as s:
    s.bind(("127.0.0.1",0))
    print(s.getsockname()[1])')
    qemu-system-x86_64 -name r3-experience -machine q35,accel=kvm -cpu host -smp 3 -m 4096 \
      -drive if=pflash,format=raw,unit=0,file=/usr/share/OVMF/OVMF_CODE_4M.fd,readonly=on \
      -drive if=pflash,format=raw,unit=1,file=nvram.fd \
      -drive if=virtio,file=os.qcow2,format=qcow2,discard=unmap \
      -drive if=virtio,file=seed.img,format=raw,readonly=on \
      -drive if=none,id=data,file="$disk/data.raw",format=raw,discard=unmap,detect-zeroes=unmap \
      -device virtio-blk-pci,drive=data,serial=R3DATA \
      -drive if=none,id=anchor,file="$disk/anchor.raw",format=raw,discard=unmap,detect-zeroes=unmap \
      -device virtio-blk-pci,drive=anchor,serial=R3ANCHOR \
      -nic user,model=virtio-net-pci,mac=52:54:00:04:37:61,restrict=on,hostfwd=tcp:127.0.0.1:"$port"-:22 \
      -display none -serial file:console.log -monitor none -daemonize -pidfile guest.pid
    echo "$port" >port
    ;;
 pin)
    [[ ! -f known ]]
    sed -n 's/^.*R3KEY \(ssh-ed25519 [A-Za-z0-9+\/=]*\).*/r3-experience \1/p' console.log >known.new
    [[ $(wc -l <known.new) == 1 ]] && mv known.new known
    ;;
 jenn|provision)
    who=$1; shift
    exec ssh -F /home/jenn/.ssh/config -i "$root/$who-key" -o IdentitiesOnly=yes -o IdentityAgent=none -o ForwardX11=no -o AddKeysToAgent=no \
      -o HostKeyAlias=r3-experience -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$root/known" \
      -o UpdateHostKeys=no -o BatchMode=yes -o ForwardAgent=no -o ConnectTimeout=8 \
      -p "$(cat port)" "$who@127.0.0.1" "$@"
    ;;
 *) echo "prepare | start | pin | jenn command | provision command" >&2; exit 2 ;;
esac

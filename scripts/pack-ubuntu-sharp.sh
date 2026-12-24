#!/usr/bin/env bash
# Ubuntu 26.04 amd64 only. Run on a fresh isolated linux-unpacked staging
# directory after electron-builder, before generating the final package hashes.
set -euo pipefail
ulimit -c 0
unset LD_LIBRARY_PATH LD_PRELOAD
out=$(realpath -e "${1:?expected fresh linux-unpacked directory}")
img=$out/resources/app.asar.unpacked/node_modules/@img
lib=$img/sharp-libvips-linux-x64/lib
addon=$img/sharp-linux-x64/lib/sharp-linux-x64-0.35.5.node
name=libvips-cpp.so.8.18.7
notice=$out/resources/ubuntu-sharp
test -f "$out/resources/app.asar"
test ! -e "$notice"
test "$(realpath -e "$lib")" = "$lib"
# Never silently change the target for a different sharp/libvips release.
printf '%s  %s\n' \
    cf896cc1b7f3ae9c3e8eb3d7b2b198b8de2824ff7d0681d684bab5a825def335 "$addon" \
    4aa73553408c3964071728f4a231a8e86918e39bc49f1fbae75355f7ea933ea9 "$lib/$name" | sha256sum --check

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
apt-get download libvips42t64:amd64=8.18.0-1build1 libcgif0:amd64=0.5.1-1 libmatio14:amd64=1.5.30-2
cat > DEBS.sha256 <<'SUMS'
212a5719e76a7482b499c5e51552de6bd57ef584f20426b87d611beb8477cbaa  libvips42t64_8.18.0-1build1_amd64.deb
8f05f8df80767e189c689ca39fedeb00f4a7c39ac9901fe494685f52d0af826c  libcgif0_0.5.1-1_amd64.deb
20a097f78dcfb00b8eb8fea8b105575c6987c9b269dec7da18d749da98f1e1d8  libmatio14_1.5.30-2_amd64.deb
SUMS
sha256sum --check DEBS.sha256
for deb in *.deb; do dpkg-deb -x "$deb" root; done
mkdir "$notice"
cp DEBS.sha256 /usr/share/common-licenses/LGPL-2.1 "$notice/"
for pkg in libvips42t64 libcgif0 libmatio14; do
    cp "root/usr/share/doc/$pkg/copyright" "$notice/$pkg.copyright"
done
cat > "$notice/SOURCES" <<'SOURCES'
Ubuntu resolute/universe amd64, unmodified shared libraries
https://launchpad.net/ubuntu/+source/vips/8.18.0-1build1
https://launchpad.net/ubuntu/+source/cgif/0.5.1-1
https://launchpad.net/ubuntu/+source/libmatio/1.5.30-2
The sharp loader filename libvips-cpp.so.8.18.7 contains Ubuntu libvips-cpp.so.42 (8.18.0).
SOURCES

src=root/usr/lib/x86_64-linux-gnu
for dep in libvips.so.42 libcgif.so.0 libmatio.so.14; do
    install -m 644 "$src/$dep" "$lib/$dep"
done
install -m 644 "$src/libvips-cpp.so.42" "$lib/$name"
(cd "$lib" && sha256sum "$name" libvips.so.42 libcgif.so.0 libmatio.so.14) > "$notice/LIBS.sha256"
# Use the actual addon's inherited RPATH. Check transitive host dependencies.
ldd "$addon" > dependencies
if grep -F 'not found' dependencies; then exit 1; fi
for dep in "$name" libvips.so.42 libcgif.so.0 libmatio.so.14; do
    resolved=$(awk -v dep="$dep" '$1==dep {print $3}' dependencies)
    test "$(realpath -e "$resolved")" = "$lib/$dep"
done

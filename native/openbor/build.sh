#!/bin/sh
# Builds the two files Clarity plays OpenBOR games with, into assets/bin/linux/openbor/:
#   borplayer            the window, sound and controllers (borplayer.c)
#   anybor_libretro.so   AnyBOR, https://github.com/retrodiv/AnyBOR-libretro, at a pinned commit
#   ANYBOR-LICENSES.txt  its licences. Two of its engines (3400 and 3741) forbid selling it.
#
# ⚠️ A release needs these built against glibc 2.34 or older, which is Clarity's floor: run this
# inside an older container. Built on the desktop it asks for 2.38 and works only there.
# Usage: build.sh <AnyBOR source directory>
set -eu
here=$(cd "$(dirname "$0")" && pwd); src=$1; out=$here/../../assets/bin/linux/openbor
mkdir -p "$out"
[ -f "$src/anybor_libretro.so" ] || make -C "$src"
cp "$src/anybor_libretro.so" "$out/"; cp "$src/NOTICE.txt" "$out/ANYBOR-LICENSES.txt"
cp "$here/LICENSE-FartsBOR.txt" "$out/BORPLAYER-LICENSE.txt"
cc -O2 -Wall -Wextra -o "$out/borplayer" "$here/borplayer.c" $(sdl2-config --cflags --libs) -ldl

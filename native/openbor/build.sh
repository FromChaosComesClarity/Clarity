#!/bin/sh
# Builds what Clarity plays OpenBOR games with, into assets/bin/linux/openbor/:
#   anybor_libretro.so   AnyBOR, https://github.com/retrodiv/AnyBOR-libretro, at a pinned commit
#   borplayer            the window, sound and controllers (borplayer.c), with SDL2 inside it
#   *-LICENSE*.txt       two of AnyBOR's engines (3400 and 3741) may be given away but not sold
#
# Everything is fetched by checksum and built in the container of Containerfile, for its old
# glibc. Run it from anywhere:  native/openbor/build.sh
# To publish: tar the folder as openbor-vN.tar.gz, upload it, and update scripts/fetch-binaries.mjs.
set -eu
ANYBOR=4e93b1e9f41af3c433e5f3db72b5d679bf6e8cac                          # 0.3.0, as in Batocera
ANYBOR_SHA=becac5569303a22bd8573c62e2be7da4f802804b32e82822a4c37058f1358d75
SDL=2.32.10
SDL_SHA=5f5993c530f084535c65a6879e9b26ad441169b3e25d789d83287040a9ca5165
here=$(cd "$(dirname "$0")" && pwd)

if [ "${1:-}" != inside ]; then
    root=$(cd "$here/../.." && pwd); mkdir -p "$root/assets/bin/linux/openbor"
    podman build -t clarity-openbor "$here"
    exec podman run --rm -v "$here:/src:ro,Z" -v "$root/assets/bin/linux/openbor:/out:Z" clarity-openbor /src/build.sh inside
fi

get() { curl -fsSL -o "$1" "$2"; echo "$3  $1" | sha256sum -c -; mkdir "$4"; tar -xzf "$1" -C "$4" --strip-components=1; }
cd /tmp
get anybor.tar.gz "https://codeload.github.com/retrodiv/AnyBOR-libretro/tar.gz/$ANYBOR" "$ANYBOR_SHA" anybor
get sdl.tar.gz "https://github.com/libsdl-org/SDL/releases/download/release-$SDL/SDL2-$SDL.tar.gz" "$SDL_SHA" sdl

( cd sdl && ./configure --prefix=/tmp/sdl2 --disable-shared --enable-static >/dev/null && make -s -j"$(nproc)" && make -s install )
NUMPROC=$(nproc) GLIBC_MAX=2.34 make -C anybor

cp anybor/anybor_libretro.so /out/
cp anybor/NOTICE.txt /out/ANYBOR-LICENSES.txt
cp sdl/LICENSE.txt /out/SDL2-LICENSE.txt
cp /src/LICENSE-FartsBOR.txt /out/BORPLAYER-LICENSE.txt
cc -O2 -Wall -Wextra -o /out/borplayer /src/borplayer.c $(/tmp/sdl2/bin/sdl2-config --cflags --static-libs) -ldl
strip /out/borplayer
/out/borplayer --core /out/anybor_libretro.so --list-engines | wc -l

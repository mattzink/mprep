#!/bin/sh
# Repair the mise conda clang sysroot link scripts on Debian/Ubuntu multiarch
# hosts: the conda sysroot's libc.so/libm.so linker scripts point at RHEL-style
# /lib64 paths that do not exist there, so native links fail. Rewrite them to
# the host's multiarch paths when those exist. Idempotent and a no-op on hosts
# where the target paths are absent.
set -eu

clang_root=$(mise where clang 2>/dev/null || true)
if [ -z "$clang_root" ]; then
  exit 0
fi
sysroot="$clang_root/x86_64-conda-linux-gnu/sysroot"
if [ ! -d "$sysroot" ]; then
  exit 0
fi

libdir=/lib/x86_64-linux-gnu
if [ ! -e "$libdir/libc.so.6" ] || [ ! -e "$libdir/libm.so.6" ]; then
  exit 0
fi

for f in \
  lib64/libc.so lib64/libm.so \
  lib/libc.so lib/libm.so \
  usr/lib64/libc.so usr/lib64/libm.so \
  usr/lib/libc.so usr/lib/libm.so
do
  [ -f "$sysroot/$f" ] || continue
  sed -i \
    -e "s#/lib64/libc\\.so\\.6#$libdir/libc.so.6#g" \
    -e "s#/lib64/libm\\.so\\.6#$libdir/libm.so.6#g" \
    -e "s#/lib64/libmvec\\.so\\.1#$libdir/libmvec.so.1#g" \
    -e "s#/usr/lib64/libc_nonshared\\.a#$libdir/libc_nonshared.a#g" \
    "$sysroot/$f"
done

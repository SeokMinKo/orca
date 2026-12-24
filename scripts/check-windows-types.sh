#!/bin/bash
# Runs clippy over the Windows code from another system. The C code of dependencies is replaced by
# empty objects, so this proves that the Rust code type-checks and nothing more: no linking, no tests.
# Needs: rustup target add x86_64-pc-windows-gnu
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}/windows-types"
stubs="$CARGO_TARGET_DIR/stubs"
mkdir -p "$stubs" src-tauri/windows-stage

# Only target-prefixed names: a stub called `cc` would also become the linker of this system.
cat > "$stubs/x86_64-w64-mingw32-gcc" <<'STUB'
#!/bin/sh
out= previous= last= preprocess=
for a in "$@"; do
  [ "$previous" = -o ] && out=$a
  case $a in -o?*) out=${a#-o} ;; -E) preprocess=1 ;; esac
  previous=$a last=$a
done
[ -n "$preprocess" ] && exec cc -E "$last"
[ -z "$out" ] || : > "$out"
STUB
cat > "$stubs/x86_64-w64-mingw32-ar" <<'STUB'
#!/bin/sh
for a in "$@"; do case $a in *.a | *.lib | *.o) : > "$a" ;; esac; done
STUB
chmod +x "$stubs"/*
ln -sf x86_64-w64-mingw32-gcc "$stubs/x86_64-w64-mingw32-g++"
ln -sf x86_64-w64-mingw32-ar "$stubs/x86_64-w64-mingw32-ranlib"
ln -sf x86_64-w64-mingw32-ar "$stubs/x86_64-w64-mingw32-windres"

# The app's build script wants the programs it bundles to exist.
for name in orca-lite orca-lite-daemon; do
  [ -e "src-tauri/windows-stage/$name.exe" ] || : > "src-tauri/windows-stage/$name.exe"
done
PATH="$stubs:$PATH" AWS_LC_SYS_PREBUILT_NASM=1 \
  cargo clippy --locked --target x86_64-pc-windows-gnu --workspace --all-targets -- -D warnings

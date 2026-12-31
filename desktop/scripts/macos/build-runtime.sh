#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${1:?runtime target is required}"
DESTINATION="${2:?runtime destination is required}"
eval "$(python3 "$ROOT/scripts/release_manifest.py" shell --target "$TARGET")"

UV="$ROOT/artifacts/macos/$TARGET/input/uv/uv"
WHEELS=("$ROOT"/resources/nanobot/nanobot_ai-*.whl)
[[ -x "$UV" ]] || { echo "uv is missing: $UV" >&2; exit 1; }
[[ ${#WHEELS[@]} -eq 1 && -f "${WHEELS[0]}" ]] || {
  echo "Expected one bundled nanobot wheel" >&2; exit 1;
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nanobot-bundled-runtime.XXXXXX")"
STAGED="$WORK/runtime"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

mkdir -p "$STAGED"
UV_ENV=(
  UV_NO_CONFIG=1
  UV_PYTHON_INSTALL_REGISTRY=0
  UV_CACHE_DIR="$ROOT/.tools/uv-cache"
)

env "${UV_ENV[@]}" "$UV" --no-config python install "$PYTHON_VERSION" \
  --install-dir "$STAGED/python" --managed-python --no-registry
PYTHON_EXECUTABLE="$(find "$STAGED/python" -type f \
  -path "*/bin/python${PYTHON_VERSION%.*}" -print -quit)"
[[ -n "$PYTHON_EXECUTABLE" ]] || {
  echo "Managed Python $PYTHON_VERSION was not installed" >&2; exit 1;
}

env "${UV_ENV[@]}" "$UV" --no-config venv \
  --relocatable --no-project --python "$PYTHON_EXECUTABLE" --no-python-downloads \
  "$STAGED/venv"
env "${UV_ENV[@]}" "$UV" --no-config pip install \
  --python "$STAGED/venv/bin/python" --no-python-downloads \
  --constraint "$CONSTRAINTS_PATH" --link-mode copy \
  "${WHEELS[0]}[api]"
touch "$STAGED/venv/nanobot-application"

PYTHON_PREFIX="$(dirname "$(dirname "$PYTHON_EXECUTABLE")")"
PYTHON_NAME="$(basename "$PYTHON_PREFIX")"
ln -snf "../../python/$PYTHON_NAME/bin/python${PYTHON_VERSION%.*}" \
  "$STAGED/venv/bin/python"
for alias_candidate in "$STAGED"/python/cpython-"${PYTHON_VERSION%.*}"-*-none; do
  [[ -L "$alias_candidate" ]] && ln -snf "$PYTHON_NAME" "$alias_candidate"
done

SYSCONFIG_FILE="$(find "$PYTHON_PREFIX/lib/python${PYTHON_VERSION%.*}" -maxdepth 1 \
  -name '_sysconfigdata_*.py' -print -quit)"
LIBPYTHON="$PYTHON_PREFIX/lib/libpython${PYTHON_VERSION%.*}.dylib"
[[ -f "$SYSCONFIG_FILE" && -f "$LIBPYTHON" ]] || {
  echo "Managed Python relocation files are missing" >&2; exit 1;
}

python3 - "$STAGED" "$SYSCONFIG_FILE" "$ROOT" <<'PY'
import base64
import hashlib
from pathlib import Path
import runpy
import sys

runtime = Path(sys.argv[1])
sysconfig_file = Path(sys.argv[2])
build_root = Path(sys.argv[3])
values = runpy.run_path(str(sysconfig_file))["build_time_vars"]
prefix = values["prefix"]
text = sysconfig_file.read_text()
if prefix not in text:
    raise SystemExit(f"managed Python prefix not found in {sysconfig_file}")
text = text.replace(prefix, "__NANOBOT_BUNDLED_PYTHON__")
text += '''
# Resolve uv's build-time prefix after the signed app bundle is relocated.
import os as _nanobot_os
_nanobot_prefix = _nanobot_os.path.realpath(
    _nanobot_os.path.join(_nanobot_os.path.dirname(__file__), "..", "..")
)
for _nanobot_key, _nanobot_value in tuple(build_time_vars.items()):
    if isinstance(_nanobot_value, str):
        build_time_vars[_nanobot_key] = _nanobot_value.replace(
            "__NANOBOT_BUNDLED_PYTHON__", _nanobot_prefix
        )
'''
sysconfig_file.write_text(text)

for direct_url in runtime.rglob("direct_url.json"):
    record = direct_url.parent / "RECORD"
    direct_url.unlink()
    if record.is_file():
        lines = [line for line in record.read_text().splitlines()
                 if not line.split(",", 1)[0].endswith("/direct_url.json")]
        record.write_text("\n".join(lines) + "\n")
redactions = {
    str(build_root.resolve()).encode(): b"__NANOBOT_BUILD_ROOT__",
    str(runtime.resolve()).encode(): b"__NANOBOT_RUNTIME_STAGE__",
}
for sbom_file in runtime.rglob("*.dist-info/sboms/*"):
    if not sbom_file.is_file():
        continue
    data = sbom_file.read_bytes()
    sanitized = data
    for original, replacement in redactions.items():
        sanitized = sanitized.replace(original, replacement)
    if sanitized == data:
        continue
    sbom_file.write_bytes(sanitized)
    dist_info = sbom_file.parent.parent
    record = dist_info / "RECORD"
    if record.is_file():
        record_path = sbom_file.relative_to(dist_info.parent).as_posix()
        digest = base64.urlsafe_b64encode(hashlib.sha256(sanitized).digest()) \
            .rstrip(b"=").decode()
        lines = [
            f"{record_path},sha256={digest},{len(sanitized)}"
            if line.split(",", 1)[0] == record_path else line
            for line in record.read_text().splitlines()
        ]
        record.write_text("\n".join(lines) + "\n")
for bytecode in runtime.rglob("*.pyc"):
    bytecode.unlink()
for cache in sorted(runtime.rglob("__pycache__"), reverse=True):
    if not any(cache.iterdir()):
        cache.rmdir()
PY

install_name_tool -id "@rpath/libpython${PYTHON_VERSION%.*}.dylib" "$LIBPYTHON"
codesign --force --sign - "$LIBPYTHON"
sed -i '' "s|^home = .*|home = ../python/$PYTHON_NAME/bin|" "$STAGED/venv/pyvenv.cfg"

# Cache the actual startup imports, not every optional integration in the wheel.
# Only the build interpreter writes caches. Ship stable, hash-checked entries.
"$STAGED/venv/bin/python" -I -m nanobot --home "$WORK/profile" gateway --help >/dev/null
"$STAGED/venv/bin/python" -I -m nanobot --home "$WORK/profile" webui --help >/dev/null
"$STAGED/venv/bin/python" -I -c 'import nanobot.cli.gateway_runtime, nanobot.channels.websocket.runtime'
"$STAGED/venv/bin/python" -IB - "$STAGED" <<'PY'
from importlib.util import source_from_cache
from pathlib import Path
import py_compile
import sys

root = Path(sys.argv[1])
for cache in root.rglob("*.pyc"):
    source = Path(source_from_cache(str(cache)))
    py_compile.compile(source, cfile=cache,
                       dfile="/nanobot/runtime/" + source.relative_to(root).as_posix(),
                       doraise=True, invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
PY

# The managed distribution contains both a statically linked interpreter and
# the same libpython dylib. Keep the dylib and enter it through the public API.
xcrun clang -Os -arch "$(lipo -archs "$PYTHON_EXECUTABLE")" -mmacosx-version-min=13.0 \
  -I"$PYTHON_PREFIX/include/python${PYTHON_VERSION%.*}" "$ROOT/scripts/macos/runtime-python.c" \
  -L"$PYTHON_PREFIX/lib" "-lpython${PYTHON_VERSION%.*}" -Wl,-rpath,@executable_path/../lib \
  -o "$PYTHON_EXECUTABLE.new"
mv "$PYTHON_EXECUTABLE.new" "$PYTHON_EXECUTABLE"

while IFS= read -r -d '' symlink_candidate; do
  symlink_target="$(readlink "$symlink_candidate")"
  case "$symlink_target" in
    /*) echo "Bundled runtime contains an absolute symlink: $symlink_candidate" >&2; exit 1 ;;
  esac
done < <(find "$STAGED" -type l -print0)

rm -rf "$DESTINATION"
mkdir -p "$(dirname "$DESTINATION")"
mv "$STAGED" "$DESTINATION"

PYTHONDONTWRITEBYTECODE=1 "$DESTINATION/venv/bin/nanobot" --version
PYTHONDONTWRITEBYTECODE=1 "$DESTINATION/venv/bin/nanobot" gateway --help >/dev/null
PYTHONDONTWRITEBYTECODE=1 "$DESTINATION/venv/bin/nanobot" webui --help >/dev/null
echo "Bundled runtime ready: $DESTINATION"

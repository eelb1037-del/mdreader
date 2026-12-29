#!/bin/sh
# 从主仓 main 直接构建共享前端和 HarmonyOS / OpenHarmony HAP。
set -e

TOOL_ROOT="${MDREADER_HMOS_TOOL_ROOT:-/data/storage/el2/base/files/cmdtools/command-line-tools}"
if [ ! -x "$TOOL_ROOT/bin/hvigorw" ]; then
  echo "找不到 HarmonyOS Command Line Tools: $TOOL_ROOT" >&2
  echo "可设置 MDREADER_HMOS_TOOL_ROOT 指向 command-line-tools 目录" >&2
  exit 1
fi

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CORE_DIR="${MDREADER_CORE_DIR:-$PROJECT_DIR/..}"
VERSION=$(node -p "require('$CORE_DIR/package.json').version")

# 版本号唯一来源：主仓 package.json。
node "$PROJECT_DIR/scripts/sync-version.mjs"

# 共享核心构建后直接同步进 HAP，不再维护第二份手工复制的 web dist。
(cd "$CORE_DIR" && npm run build)
"$PROJECT_DIR/scripts/sync-web.sh"

export LD_PRELOAD="$HOME/.harmonybrew/opt/uname-is-linux/lib/libuname.so"
export JAVA_HOME="$HOME/.harmonybrew/opt/openjdk"
export DEVECO_SDK_HOME="$TOOL_ROOT/sdk"
export OHOS_SDK="$TOOL_ROOT/sdk/default/openharmony"
export PATH="$TOOL_ROOT/bin:$TOOL_ROOT/tool/node/bin:$JAVA_HOME/bin:$OHOS_SDK/toolchains/lib:$OHOS_SDK/native/build-tools/cmake/bin:$OHOS_SDK/native/llvm/bin:$PATH"

cd "$PROJECT_DIR"
hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon

mkdir -p dist
cp entry/build/default/outputs/default/entry-default-unsigned.hap "dist/MDReader-${VERSION}-unsigned.hap"
echo "HAP: $PROJECT_DIR/dist/MDReader-${VERSION}-unsigned.hap"

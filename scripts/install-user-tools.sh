#!/usr/bin/env bash
# Developer tools installed into /home/ubuntu, which is on the data volume.
# Each install is skipped when the tool is already there, so instance replacement keeps them.
# Run as the ubuntu user.
set -euo pipefail

if [ "$(id -un)" != "ubuntu" ]; then
  echo "[install-user-tools] run as ubuntu" >&2
  exit 1
fi

log() { echo "[install-user-tools] $*"; }
NVM_VERSION=v0.41.0

mkdir -p "$HOME/projects" "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"

# Node.js LTS through nvm. nvm's scripts reference unset variables, so relax -u around them.
if [ ! -s "$HOME/.nvm/nvm.sh" ]; then
  log "installing nvm $NVM_VERSION"
  curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh" | bash
fi
set +u
# shellcheck source=/dev/null
. "$HOME/.nvm/nvm.sh"
if [ "$(nvm version default)" = "N/A" ]; then
  log "installing Node.js LTS"
  nvm install --lts
  nvm alias default 'lts/*'
fi
nvm use default >/dev/null
set -u

for pkg in pnpm aws-cdk; do
  if ! npm ls -g "$pkg" >/dev/null 2>&1; then
    log "installing $pkg"
    npm install -g "$pkg"
  fi
done

if ! command -v uv >/dev/null; then
  log "installing uv"
  curl -LsSf https://astral.sh/uv/install.sh | UV_NO_MODIFY_PATH=1 sh
fi

if ! command -v claude >/dev/null; then
  log "installing Claude Code"
  curl -fsSL https://claude.ai/install.sh | bash
fi

# Stable paths for the Node tools. The PATH T3 gives its agents includes nvm's versioned bin
# directory, which goes stale on every Node upgrade; ~/.local/bin does not. These links follow
# the nvm default and are refreshed on every bootstrap run.
node_bin="$(dirname "$(nvm which default)")"
for tool in node npm npx corepack pnpm; do
  if [ -x "$node_bin/$tool" ]; then
    ln -sfn "$node_bin/$tool" "$HOME/.local/bin/$tool"
  fi
done

# The T3 binary only. Signing in to T3 Connect needs a person (docs/cloud-setup.md step 5).
if ! command -v t3 >/dev/null && [ ! -x "$HOME/.t3/bin/t3" ]; then
  log "installing T3 Code"
  curl -fsSL https://t3.codes/install.sh | sh
fi

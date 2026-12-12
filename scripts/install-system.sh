#!/usr/bin/env bash
# System-wide setup on the root disk: swap, packages, GitHub CLI, Docker, AWS CLI, SSM Agent.
# These live outside /home/ubuntu, so a replacement instance reinstalls them.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

log() { echo "[install-system] $*"; }

# 4 GB swapfile as a safeguard against memory exhaustion.
if ! grep -qx /swapfile < <(swapon --show=NAME --noheadings); then
  log "creating swapfile"
  [ -f /swapfile ] || fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/90-workstation.conf
sysctl -q -p /etc/sysctl.d/90-workstation.conf

# Third-party apt repositories, following each vendor's Ubuntu instructions.
install -m 0755 -d /etc/apt/keyrings
arch="$(dpkg --print-architecture)"
# shellcheck source=/dev/null
codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"

if [ ! -f /etc/apt/sources.list.d/github-cli.list ]; then
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$arch signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
fi

if [ ! -f /etc/apt/sources.list.d/docker.list ]; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $codename stable" \
    > /etc/apt/sources.list.d/docker.list
fi

log "installing packages"
# Unattended upgrades can hold the dpkg lock right after boot; wait for it instead of failing.
apt-get -o DPkg::Lock::Timeout=600 update -q
apt-get -o DPkg::Lock::Timeout=600 install -y -q \
  git build-essential curl jq tmux unzip ripgrep ca-certificates \
  python3 python3-venv python3-pip \
  gh \
  docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker ubuntu

# AWS CLI v2. User data installs it first when missing; this keeps re-runs current.
if ! grep -q '^aws-cli/2' <<< "$(aws --version 2>/dev/null || true)"; then
  log "installing AWS CLI v2"
  curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip -o /tmp/awscliv2.zip
  rm -rf /tmp/aws && unzip -q /tmp/awscliv2.zip -d /tmp && /tmp/aws/install --update
fi

# Session Manager is the emergency way in; make sure its agent is present and running.
if ! snap list amazon-ssm-agent >/dev/null 2>&1; then
  log "installing SSM Agent"
  snap install amazon-ssm-agent --classic
fi
snap start --enable amazon-ssm-agent.amazon-ssm-agent >/dev/null

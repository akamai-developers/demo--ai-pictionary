#!/usr/bin/env bash
# Runs once on the node, from cloud-init. Installs Docker. With a GPU driver
# branch it also installs the NVIDIA driver and container toolkit, and holds
# the driver packages so an upgrade cannot replace them under a running
# container.
#
# Usage: bootstrap.sh <demo-name> <deploy-user> <nvidia-driver-branch|none>
set -euo pipefail

USAGE="usage: bootstrap.sh <demo-name> <deploy-user> <nvidia-driver-branch|none>"
DEMO_NAME="${1:?$USAGE}"
DEPLOY_USER="${2:?$USAGE}"
DRIVER_BRANCH="${3:?$USAGE}"
STATE_DIR="/var/lib/$DEMO_NAME"
LOG="/var/log/$DEMO_NAME-bootstrap.log"

exec > >(tee -a "$LOG") 2>&1
echo "=== bootstrap started $(date -Is): $DEMO_NAME, user $DEPLOY_USER, driver branch $DRIVER_BRANCH"

export DEBIAN_FRONTEND=noninteractive
mkdir -p "$STATE_DIR"

# apt runs while cloud-init's own package module may still hold the lock.
apt_get() { apt-get -o DPkg::Lock::Timeout=600 "$@"; }

# The Ubuntu release name, noble for 24.04. Read from the image, so another
# image fails on a missing suite.
# shellcheck source=/dev/null
. /etc/os-release
: "${VERSION_CODENAME:?/etc/os-release has no VERSION_CODENAME}"

# ---- prerequisites ----------------------------------------------------------
apt_get update
apt_get install -y --no-install-recommends ca-certificates curl gnupg rsync jq

install -m 0755 -d /etc/apt/keyrings

# ---- Docker -----------------------------------------------------------------
# From Docker's own repo. Ubuntu's docker.io has no compose v2 plugin.
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${VERSION_CODENAME}
Components: stable
Architectures: amd64
Signed-By: /etc/apt/keyrings/docker.asc
EOF

if [ "$DRIVER_BRANCH" = none ]; then
	apt_get update
	apt_get install -y --no-install-recommends \
		docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
	systemctl enable --now docker
else
	# ---- NVIDIA driver ------------------------------------------------------
	# From NVIDIA's CUDA repo, where the driver branch can be pinned.
	curl -fsSL -o /tmp/cuda-keyring.deb \
		https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
	dpkg -i /tmp/cuda-keyring.deb
	rm -f /tmp/cuda-keyring.deb

	# ---- NVIDIA container toolkit -------------------------------------------
	curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
		| gpg --dearmor -o /etc/apt/keyrings/nvidia-container-toolkit.gpg
	cat >/etc/apt/sources.list.d/nvidia-container-toolkit.list <<'EOF'
deb [signed-by=/etc/apt/keyrings/nvidia-container-toolkit.gpg] https://nvidia.github.io/libnvidia-container/stable/deb/amd64 /
EOF

	apt_get update

	# ---- what dkms needs to build the kernel module -------------------------
	# dkms builds the nvidia module and needs a C compiler, which it only
	# recommends. Install it first, in its own apt transaction, or the build
	# fails with "Failed CC sanity check".
	apt_get install -y --no-install-recommends \
		build-essential "linux-headers-$(uname -r)"

	apt_get install -y --no-install-recommends \
		"cuda-drivers-${DRIVER_BRANCH}" \
		docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
		nvidia-container-toolkit

	# Stop here if dkms did not build the module. A branch with precompiled
	# modules has no dkms entry, so only a dkms build that exists is judged.
	if dkms status 2>/dev/null | grep -q '^nvidia/'; then
		dkms status | grep -q '^nvidia/.*: installed' || {
			echo "dkms did not build the nvidia module:" >&2
			dkms status >&2
			echo "the compiler errors are in /var/lib/dkms/nvidia/*/build/make.log" >&2
			exit 1
		}
		echo "dkms built the nvidia module: $(dkms status | grep '^nvidia/')"
	fi

	# ---- wire the toolkit into Docker ---------------------------------------
	# Add the nvidia runtime to /etc/docker/daemon.json. Without it no GPU
	# service starts.
	nvidia-ctk runtime configure --runtime=docker
	systemctl enable --now docker
	systemctl restart docker

	# ---- hold the driver ----------------------------------------------------
	# Hold the driver packages. An upgrade would replace the kernel module
	# under running containers. Hold what was installed: the package set
	# differs between dkms and precompiled branches.
	mapfile -t nvidia_packages < <(
		dpkg-query -W -f '${Package} ${Status}\n' 'nvidia-*' 'libnvidia-*' 'cuda-*' 2>/dev/null \
			| awk '$4 == "installed" { print $1 }'
	)
	if [ "${#nvidia_packages[@]}" -eq 0 ]; then
		echo "no nvidia packages are installed. the driver install did not work." >&2
		exit 1
	fi
	echo "holding ${#nvidia_packages[@]} driver packages"
	apt-mark hold "${nvidia_packages[@]}"

	cat >"/etc/apt/apt.conf.d/51-$DEMO_NAME-hold-nvidia" <<'EOF'
// The NVIDIA driver is held with apt-mark. See deploy/cloud-init/bootstrap.sh.
Unattended-Upgrade::Package-Blacklist {
	"^nvidia-";
	"^libnvidia-";
	"^cuda-";
	"^linux-modules-nvidia-";
};
EOF
fi

# ---- where the repo lands ---------------------------------------------------
# deploy.sh rsyncs into here as the deploy user.
install -d -m 0755 "/opt/$DEMO_NAME"
chown "$DEPLOY_USER:$(id -gn "$DEPLOY_USER")" "/opt/$DEMO_NAME"

echo "=== bootstrap finished $(date -Is)"
# cloud-init reboots next. On the boot after, bootcmd turns this marker into
# "ready", which deploy.sh waits for.
date -Is >"$STATE_DIR/installed"

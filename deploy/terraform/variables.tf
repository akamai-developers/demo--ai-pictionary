# deploy.sh writes every value here, from .env, into deploy.auto.tfvars.

variable "region" {
  description = "Akamai Cloud region, from LINODE_REGION in .env."
  type        = string
  default     = "us-ord"

  validation {
    # The shape of a region id only. Which regions sell the plan changes by
    # the hour, so that is not written down here.
    condition     = can(regex("^[a-z]{2}-[a-z]+(-[0-9]+)?$", var.region))
    error_message = "region must be a region id such as us-ord or de-fra-2."
  }
}

variable "instance_type" {
  description = "The plan, from LINODE_TYPE in .env. It sets the hourly price."
  type        = string

  validation {
    condition     = can(regex("^g[0-9]+-[a-z0-9-]+$", var.instance_type))
    error_message = "instance_type must be a plan id such as g6-standard-2 or g2-gpu-rtx4000a1-s."
  }
}

variable "image" {
  description = "Base image. Ubuntu 24.04 is what the cloud-init file is written for."
  type        = string
  default     = "linode/ubuntu24.04"
}

variable "ssh_public_key" {
  description = "The public half of the deploy keypair. deploy.sh makes .local/ssh/id_ed25519 and passes the .pub here."
  type        = string

  validation {
    condition     = can(regex("^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) ", trimspace(var.ssh_public_key)))
    error_message = "ssh_public_key must be one line of OpenSSH public key text, not a path and not a private key."
  }
}

variable "admin_cidrs" {
  description = "The only addresses allowed to reach port 22, as IPv4 CIDR blocks. deploy.sh writes ADMIN_CIDR from .env here, split on its commas, or your public IP as a /32."
  type        = list(string)

  validation {
    condition = length(var.admin_cidrs) > 0 && alltrue([
      for block in var.admin_cidrs :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}/[0-9]{1,2}$", block)) && can(cidrhost(block, 0))
    ])
    error_message = "admin_cidrs must be one or more IPv4 CIDR blocks, for example [\"203.0.113.4/32\"]."
  }

  validation {
    # SSH is never open to the whole internet, in any mode.
    condition     = alltrue([for block in var.admin_cidrs : !endswith(block, "/0")])
    error_message = "admin_cidrs must not contain a /0 block. That is the whole internet. Name the addresses you deploy from."
  }
}

variable "public" {
  description = "false is private mode: only SSH is open, and you connect with make tunnel. true opens 80 and 443 to the world, so the gateway can get a certificate and serve HTTPS. The key is required either way."
  type        = bool
  default     = false
}

variable "deploy_user" {
  description = "The non-root user that owns the repo and runs Docker on the node."
  type        = string
  default     = "deploy"
}

variable "gpu_driver_branch" {
  description = "Empty installs no GPU driver. Otherwise the branch installed from NVIDIA's own apt repo as cuda-drivers-<branch>, for example 580."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^[0-9]{0,4}$", var.gpu_driver_branch))
    error_message = "gpu_driver_branch must be empty or a driver branch number such as 580."
  }
}

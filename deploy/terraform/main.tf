# One firewall and one instance behind it. The instance is created already
# attached to the firewall, so it is never online without it. State is local
# and gitignored.

locals {
  # The demo's name, from deploy/demo.name: the tag on both resources and the
  # instance's label. deploy/scripts/lib.sh reads the same file, so the scripts
  # and Terraform cannot disagree on the tag.
  tag = trimspace(file("${path.module}/../demo.name"))

  # Private mode: one inbound rule, SSH from the admin blocks. Public mode adds
  # ports 80 and 443. The gateway still requires the key.
  ssh_rule = [{
    label    = "ssh-admin"
    protocol = "TCP"
    ports    = "22"
    ipv4     = var.admin_cidrs
  }]

  web_rules = var.public ? [
    {
      label    = "http-acme-and-redirect"
      protocol = "TCP"
      ports    = "80"
      ipv4     = ["0.0.0.0/0"] # public-ok: the certificate check and the redirect to HTTPS
    },
    {
      label    = "https"
      protocol = "TCP"
      ports    = "443"
      ipv4     = ["0.0.0.0/0"] # public-ok: HTTPS, and the gateway asks for the key
    },
  ] : []

  inbound_rules = concat(local.ssh_rule, local.web_rules)

  user_data = templatefile("${path.module}/../cloud-init/user-data.yaml.tftpl", {
    name = local.tag
    # A real file, so shellcheck can lint it. It arrives base64 encoded, so it
    # needs no YAML or Terraform escaping.
    bootstrap_script  = file("${path.module}/../cloud-init/bootstrap.sh")
    ssh_public_key    = trimspace(var.ssh_public_key)
    deploy_user       = var.deploy_user
    gpu_driver_branch = var.gpu_driver_branch != "" ? var.gpu_driver_branch : "none"
  })
}

resource "linode_instance" "node" {
  label  = local.tag
  region = var.region
  type   = var.instance_type
  image  = var.image
  tags   = [local.tag]

  # The API needs root_pass or authorized_keys with an image. This is the same
  # deploy key. cloud-init turns root SSH off.
  authorized_keys = [trimspace(var.ssh_public_key)]

  # No private network address. It would be one more way in.
  private_ip = false

  # Attached at creation, so the instance is never online without it.
  # Changing this value later replaces the instance.
  firewall_id = tonumber(linode_firewall.node.id)

  # Legacy interfaces, so the firewall covers the whole instance. With
  # interface_generation = "linode" a firewall binds to one interface instead.
  # Pinned, because the account's default for new Linodes can change.
  interface_generation = "legacy_config"

  metadata {
    user_data = base64encode(local.user_data)
  }

  lifecycle {
    precondition {
      condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", local.tag))
      error_message = "deploy/demo.name must be 3 to 31 lower-case letters, digits or dashes, starting with a letter."
    }
  }
}

resource "linode_firewall" "node" {
  label = "${local.tag}-fw"
  tags  = [local.tag]

  # Drop everything inbound that no rule below accepts. Outbound is open,
  # because the node has to reach Docker Hub for images and apt for packages.
  inbound_policy  = "DROP"
  outbound_policy = "ACCEPT"

  dynamic "inbound" {
    for_each = local.inbound_rules

    content {
      label    = inbound.value.label
      action   = "ACCEPT"
      protocol = inbound.value.protocol
      ports    = inbound.value.ports
      ipv4     = inbound.value.ipv4
    }
  }

  # No `linodes` list here. The instance names this firewall in firewall_id,
  # which is what puts the firewall first.
}

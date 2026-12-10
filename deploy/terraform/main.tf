# One firewall, then one instance behind it. Nothing else.
#
# The firewall is made first and the instance is created already attached to
# it, so the instance is never online without it. If the instance fails to
# create, what is left is a firewall, which costs nothing and exposes nothing.
#
# State is local and gitignored. There is no remote backend, because a demo
# that needs a bucket before it can deploy is a demo nobody runs.

locals {
  # The demo's name, from the one-line file deploy/demo.name. It is the tag on
  # both resources and the instance's label. Read from a file, not a variable:
  # deploy/scripts/lib.sh reads the same file, and destroy.sh asks the API
  # whether anything with this tag is left. A variable here would let a typo
  # create resources that check cannot see.
  tag = trimspace(file("${path.module}/../demo.name"))

  # Private mode is one inbound rule, with every admin block in it. Public
  # mode adds two, because the certificate check has to reach port 80 and
  # browsers have to reach 443. The key is still required behind both.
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
    # The script is a real file so shellcheck can lint it and a person can
    # read it without a template in the way. It arrives base64 encoded, so
    # nothing in it needs YAML or Terraform escaping.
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

  # The Linode API wants root_pass or authorized_keys when an image is given.
  # This is the same deploy key, and cloud-init turns root SSH off a minute
  # later. A generated root password would be a second secret to look after
  # for no gain.
  authorized_keys = [trimspace(var.ssh_public_key)]

  # No private networking. Nothing else in the account has any business
  # reaching this node, and a 192.168.128.0/17 address is one more way in.
  private_ip = false

  # Attached at creation, so the instance is never online without it.
  # Changing this value later replaces the instance.
  firewall_id = tonumber(linode_firewall.node.id)

  # Interfaces on the configuration profile, so the firewall above governs
  # the whole instance. With interface_generation = "linode" a firewall binds
  # to an individual interface instead, and the account-wide default for new
  # Linodes can change under you. Pinning it keeps the firewall attached
  # either way.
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

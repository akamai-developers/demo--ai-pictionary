# The firewall's rules, checked without the cloud. The Linode provider is
# replaced by a mock, so this needs no token and creates nothing.
#
#   terraform -chdir=deploy/terraform test

mock_provider "linode" {}

variables {
  instance_type  = "g6-standard-2"
  ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderKeyForTheMockProviderOnly00000000 test"
  admin_cidrs    = ["203.0.113.4/32"]
}

run "private_mode_opens_ssh_to_the_admin_only" {
  command = plan

  assert {
    condition     = linode_firewall.node.inbound_policy == "DROP"
    error_message = "The firewall must drop inbound traffic that no rule accepts."
  }

  assert {
    condition     = length(linode_firewall.node.inbound) == 1
    error_message = "Private mode must have exactly one inbound rule."
  }

  assert {
    condition     = linode_firewall.node.inbound[0].ports == "22"
    error_message = "Private mode's one rule must be SSH."
  }

  assert {
    condition     = tolist(linode_firewall.node.inbound[0].ipv4) == tolist(["203.0.113.4/32"])
    error_message = "SSH must be open to the admin addresses and nothing else."
  }

  assert {
    condition     = contains(linode_instance.node.tags, linode_instance.node.label) && contains(linode_firewall.node.tags, linode_instance.node.label)
    error_message = "Both resources must carry the demo's tag, or make destroy cannot find them."
  }
}

run "public_mode_adds_80_and_443_and_nothing_else" {
  command = plan

  variables {
    public = true
  }

  assert {
    condition     = toset([for rule in linode_firewall.node.inbound : rule.ports]) == toset(["22", "80", "443"])
    error_message = "Public mode must open 22, 80 and 443 only."
  }

  assert {
    condition     = alltrue([for rule in linode_firewall.node.inbound : tolist(rule.ipv4) == tolist(["203.0.113.4/32"]) if rule.ports == "22"])
    error_message = "SSH must stay limited to the admin addresses in public mode."
  }
}

run "the_instance_is_created_behind_the_firewall" {
  # An apply against the mock, so the ids exist. The firewall's id is fixed
  # here because the mock would hand back letters, and a real id is a number.
  command = apply

  override_resource {
    target = linode_firewall.node
    values = {
      id = "4242"
    }
  }

  assert {
    condition     = linode_instance.node.firewall_id == 4242
    error_message = "The instance must be created with firewall_id set to the firewall, so it is never online without it."
  }
}

run "ssh_is_never_open_to_the_whole_internet" {
  command = plan

  variables {
    admin_cidrs = ["0.0.0.0/0"] # public-ok: a test input that must be refused
  }

  expect_failures = [var.admin_cidrs]
}

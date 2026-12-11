output "ip_address" {
  description = "Public IPv4 of the node. The deploy scripts read this."
  # ipv4 is a set with exactly one address, because private_ip is false.
  # one() fails if that ever changes. ip_address is deprecated.
  value = one(linode_instance.node.ipv4)
}

output "label" {
  value = linode_instance.node.label
}

output "region" {
  value = linode_instance.node.region
}

output "instance_type" {
  value = linode_instance.node.type
}

output "deploy_user" {
  value = var.deploy_user
}

output "inbound_rules" {
  description = "What the firewall accepts. One rule in private mode."
  value       = local.inbound_rules
}

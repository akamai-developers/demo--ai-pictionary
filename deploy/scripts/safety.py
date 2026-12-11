#!/usr/bin/env python3
"""Static safety checks for an Akamai Cloud demo repo.

    python3 deploy/scripts/safety.py [--quiet] [repo-root]
    python3 deploy/scripts/safety.py --copy-to DIR [repo-root]

`make deploy` runs this before it creates anything, and the akamai-cloud-demo
skill's audit runs the same code. It reads files and nothing else: no
network, no cloud account, no Docker. It never runs anything from the repo.

--copy-to copies the files it read, minus any that can hold a secret, into
an empty directory. `make deploy` sends that directory to the node and
nothing else, so nothing reaches the node that this check did not see.

It fails when the repo, as it stands, would:

  1. open a firewall rule to the whole internet without saying why, or open
     anything but ports 80 and 443 that way in terraform
  2. publish a container port beyond 127.0.0.1 without saying why, or at
     all in a repo with no gateway, where nothing would check a key
  3. create an instance that is online before its firewall, or a firewall
     that is disabled, attached to nothing, or does not drop inbound traffic
     by default, or a resource with no tag
  4. run the gateway as anything but the standard one, start it without a
     key, or ship a key or an approval flag in .env.example
  5. keep a secret-bearing file where git or a docker build would pick it up
  6. run an image that is not pinned to a version
  7. hold a config file too large for this check to read

--staged checks a directory --copy-to made. `make deploy` stages once, checks
the stage, and sends that stage, so what reaches the node is what was checked.

A deliberate opening is allowed when the line that makes it says so, with a
comment containing "public-ok" and the reason. The run lists every one, so a
reviewer sees them all in one place. It applies to the gateway and to nothing
else: not to a service behind it, and not to a demo that has no gateway.

The compose reader follows indentation. It is not a YAML parser. Where a
file is written in a way it cannot follow, it says so and fails, instead of
passing something it did not read.

It is the same file in every demo. Do not edit it: the audit compares it with
the copy in the skill. Python 3.9 or newer, standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

# Built from two halves so this file does not trip its own check.
WORLD_V4 = "0.0.0.0" + "/0"
WORLD_V6 = "::" + "/0"
ALLOW_MARK = "public-ok"

SKIP_DIRS = {
    ".git", ".local", ".terraform", ".venv", "venv", "node_modules",
    "__pycache__", "dist", "build", "site", "vendor", ".next",
}
# Fixtures and prose are not deployed, so a world-open block there opens nothing.
NOT_DEPLOYED_DIRS = {"tests", "test", "docs", "doc"}
INFRA_SUFFIXES = {
    ".tf", ".tftpl", ".hcl", ".yaml", ".yml", ".json", ".py", ".sh", ".toml",
    ".ts", ".js", ".mjs", ".go", ".conf", ".cfg", ".ini", ".tpl", ".j2",
}
INFRA_NAMES = {"Caddyfile", "Dockerfile", "Makefile", "justfile"}
COMPOSE_NAME = re.compile(r"^(docker-)?compose(\.[\w.-]+)?\.ya?ml$")
LOOPBACK = {"127.0.0.1", "localhost", "::1", "[::1]"}
MOVING_TAGS = {"latest", "main", "master", "nightly", "edge", "dev", "stable", "canary"}
PUBLIC_PORTS = {"80", "443"}
PRIVATE_KEY_NAMES = {"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"}
# Terraform reads variables from both forms, and either can hold a secret.
TFVARS_SUFFIXES = (".tfvars", ".tfvars.json")
# Files that decide what gets deployed. One this check could not read is a
# failure, not an empty file.
CONFIG_SUFFIXES = {".yml", ".yaml", ".tf", ".tftpl", ".hcl", ".sh"}
CONFIG_NAMES = {"Caddyfile", "Makefile", "justfile", ".gitignore", ".dockerignore"}
# Settings that are for the person running make to give, each time. A repo's
# sample file must not answer for them.
OPERATOR_ONLY = {"YES", "FORCE", "LINODE_API_BASE"}
# Bridge options that let another machine with a route reach a container
# directly, whatever address its port is published on.
OPEN_BRIDGE = re.compile(r"gateway_mode_ipv[46]\b[\"']?\s*[:=]\s*[\"']?(routed|nat-unprotected)\b|trusted_host_interfaces\b[\"']?\s*[:=]\s*[\"']?[^\s\"']")
GATEWAY_MOUNT = "./deploy/gateway:/etc/caddy"
GATEWAY_IMAGE = "localhost/akamai-demo-caddy:2.11.9-go1.27.5"
GATEWAY_BUILD = "./deploy/caddy-build"
BUILD_FILES = ("Dockerfile", "go.mod", "go.sum")
BUILD_SHA256 = "82b5149b574125d1824fd82f037949a366da3cfbaebdca8c43278128e93d5ffe"
KEY_LINE = re.compile(r"^(\s*)[\"']?([A-Za-z0-9_.<-]+)[\"']?\s*:\s*(.*)$")
LONG_PORT_KEYS = re.compile(r"^[\"']?(target|published|host_ip|protocol|mode|name|app_protocol)[\"']?\s*:\s*(.*)$")

# Nothing this size is a config file a person wrote. Larger files are skipped.
MAX_BYTES = 2_000_000

FAIL = "FAIL"
WARN = "WARN"
NOTE = "NOTE"


def regular(root: Path, path: Path) -> bool:
    """A real file inside the repo. Not a symlink, and not reached through one:
    a repo under review must not be able to point this check at ~/.ssh."""
    try:
        if path.is_symlink() or not path.is_file():
            return False
        return path.resolve().is_relative_to(root.resolve())
    except (OSError, ValueError):
        return False


def reviewed_build(root: Path) -> bool:
    context = root / GATEWAY_BUILD
    digest = hashlib.sha256()
    try:
        if context.resolve() != root.resolve() / "deploy/caddy-build":
            return False
        if {path.name for path in context.iterdir()} != set(BUILD_FILES):
            return False
        for name in BUILD_FILES:
            path = context / name
            if not regular(root, path) or path.stat().st_size > MAX_BYTES:
                return False
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    except (OSError, RuntimeError):
        return False
    return digest.hexdigest() == BUILD_SHA256


def walked_files(root: Path) -> list[Path]:
    files = []
    for directory, names, filenames in os.walk(root, followlinks=False):
        names[:] = sorted(name for name in names if name not in SKIP_DIRS)
        files += [Path(directory) / name for name in sorted(filenames)]
    return [f for f in files if regular(root, f)]


def tracked_files(root: Path, use_git: bool = True) -> tuple[list[Path], bool]:
    """The files in the repo that git does not ignore, tracked or not: what a
    commit would hold. Every file when root is not in a repo, or when use_git
    is off, as for a stage that sits inside a repo's ignored .local/. Symlinks
    are left out."""
    if not use_git:
        return walked_files(root), False
    try:
        # core.fsmonitor=false: a repo's own git config can name a program for
        # git to run, and this must never run anything from the repo it reads.
        out = subprocess.run(
            ["git", "-c", "core.fsmonitor=false", "-C", str(root), "ls-files", "-z", "-co", "--exclude-standard"],
            capture_output=True, check=True, timeout=30,
        ).stdout
        files = [root / os.fsdecode(name) for name in out.split(b"\0") if name]
        return [f for f in files if regular(root, f)], True
    except (OSError, subprocess.SubprocessError):
        return walked_files(root), False


def read_lines(path: Path) -> list[str]:
    """The lines of a regular file of ordinary size. Anything else reads as empty."""
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_BYTES:
            return []
        # utf-8-sig drops a byte order mark, which would hide the first key.
        return path.read_text(encoding="utf-8-sig", errors="replace").splitlines()
    except OSError:
        return []


def private_key_file(path: Path) -> bool:
    if path.suffix.lower() not in {".pem", ".key"}:
        return False
    marker = b"PRIVATE KEY-----"
    tail = b""
    try:
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(65536), b""):
                window = tail + chunk
                if marker in window:
                    return True
                tail = window[-(len(marker) - 1):]
    except OSError:
        return True
    return False


def holds_a_secret(root: Path, path: Path) -> bool:
    """Files that are never copied to the node, whatever .gitignore says."""
    parts = path.relative_to(root).parts
    name = path.name
    if any(part in {".git", ".local", ".terraform", ".direnv"} for part in parts[:-1]):
        return True
    if name in {".env", ".envrc"} or name in PRIVATE_KEY_NAMES:
        return True
    if name.startswith(".env.") and not name.endswith((".example", ".sample", ".template")):
        return True
    if name.endswith(".tfstate") or name.endswith(TFVARS_SUFFIXES) or ".tfstate." in name:
        return True
    return private_key_file(path)


def deploy_manifest(root: Path, files: list[Path] | None = None) -> list[str]:
    """What `make deploy` may copy to the node: the files this check read,
    minus the ones that can hold a secret."""
    root = root.resolve()
    if files is None:
        files, _ = tracked_files(root)
    return sorted(rel(root, path) for path in files if not holds_a_secret(root, path))


def rel(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def tree_digest(root: Path) -> str:
    """One hash over every file name and every byte under root. deploy.sh
    takes it when the stage is checked and again before the stage is sent."""
    root = root.resolve()
    digest = hashlib.sha256()
    pending = [root]
    while pending:
        path = pending.pop()
        mode = path.lstat().st_mode
        digest.update(os.fsencode(rel(root, path)) + b"\0" + mode.to_bytes(4, "big"))
        if stat.S_ISDIR(mode):
            pending.extend(sorted(path.iterdir(), reverse=True))
        elif stat.S_ISREG(mode):
            content = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1 << 20), b""):
                    content.update(chunk)
            digest.update(content.digest())
        else:
            raise ValueError(f"unexpected file type in stage: {rel(root, path)}")
    return digest.hexdigest()


def unknown(value) -> bool:
    """Terraform marks unknown leaves with true, including inside collections."""
    if isinstance(value, dict):
        value = value.values()
    elif not isinstance(value, list):
        return value is True
    return any(unknown(item) for item in value)


def check_deploy_plan(plan: dict, mode: str, admin_cidrs: str, region: str, instance_type: str) -> str:
    """Compare effective values with the deployment the operator is approving."""
    if mode not in {"private", "public"} or plan["format_version"].split(".")[0] != "1":
        return "unrecognized deployment mode or Terraform plan format"
    changes = {r["address"]: r["change"] for r in plan["resource_changes"]}
    node = changes["linode_instance.node"]["after"]
    change = changes["linode_firewall.node"]
    firewall = change["after"]
    if node["region"] != region or node["type"] != instance_type:
        return "the instance region or plan differs from the one priced for this deploy"
    if node["interface_generation"] != "legacy_config":
        return "the instance requires a node-wide firewall"
    if node.get("firewall_id") is None:
        # A new firewall has no ID yet. Terraform records the dependency in
        # its configuration. The source check also requires a direct reference.
        configs = plan["configuration"]["root_module"]["resources"]
        instance = next(r for r in configs if r["address"] == "linode_instance.node")
        refs = instance["expressions"]["firewall_id"]["references"]
        if (changes["linode_instance.node"].get("after_unknown", {}).get("firewall_id") is not True
                or "linode_firewall.node.id" not in refs):
            return "the instance is missing its planned firewall attachment"
    elif str(node["firewall_id"]) != str(firewall.get("id")):
        return "the instance is attached to a different firewall"
    if firewall.get("disabled") is not False or firewall.get("inbound_policy") != "DROP":
        return "the firewall must be enabled and drop inbound traffic by default"

    pending = change.get("after_unknown", {}).get("inbound", [])
    fields = ("action", "protocol", "ports", "ipv4", "ipv6")
    if pending is True or any(any(unknown(rule.get(field)) for field in fields) for rule in pending):
        return "an inbound rule has security settings that are unknown until apply"
    admins = set(ipaddress.collapse_addresses(ipaddress.IPv4Network(c, strict=False) for c in admin_cidrs.split(",")))
    if any(block.prefixlen == 0 for block in admins):
        return "the combined SSH allowlist covers the whole internet"
    expected = {"22": admins}
    if mode == "public":
        for port in ("80", "443"):
            expected[port] = {ipaddress.IPv4Network(WORLD_V4)}
    actual = {}
    for rule in firewall["inbound"]:
        if rule["action"] == "DROP":
            continue
        if rule["action"] != "ACCEPT" or rule["protocol"] != "TCP" or rule.get("ipv6") or not rule["ipv4"]:
            return "the firewall allows traffic outside this deployment's IPv4 TCP rules"
        networks = {ipaddress.IPv4Network(c, strict=False) for c in rule["ipv4"]}
        for port in rule["ports"].split(","):
            actual.setdefault(port.strip(), set()).update(networks)
    actual = {port: set(ipaddress.collapse_addresses(blocks)) for port, blocks in actual.items()}
    if actual != expected:
        return "the planned inbound ports or source addresses differ from the selected mode and SSH allowlist"
    return ""


def skipped(root: Path, path: Path, also_not_deployed: bool = False) -> bool:
    parts = path.relative_to(root).parts[:-1]
    if any(part in SKIP_DIRS for part in parts):
        return True
    return also_not_deployed and any(part in NOT_DEPLOYED_DIRS for part in parts)


def strip_comment(line: str) -> str:
    """The line without a trailing # comment. A # inside quotes is kept."""
    quote = ""
    for index, char in enumerate(line):
        if quote:
            if char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char == "#" and (index == 0 or line[index - 1].isspace()):
            return line[:index]
    return line


def strip_hcl_comments(text: str) -> str:
    """Terraform text without #, // and /* */ comments. Line count is kept."""
    out, index, quote = [], 0, False
    while index < len(text):
        char = text[index]
        pair = text[index: index + 2]
        if quote:
            out.append(char)
            if char == '"' and text[index - 1] != "\\":
                quote = False
        elif char == '"':
            quote = True
            out.append(char)
        elif pair == "/*":
            end = text.find("*/", index + 2)
            end = len(text) if end < 0 else end + 2
            out.append("\n" * text.count("\n", index, end))
            index = end
            continue
        elif char == "#" or pair == "//":
            end = text.find("\n", index)
            index = len(text) if end < 0 else end
            continue
        else:
            out.append(char)
        index += 1
    return "".join(out)


def indent_of(line: str) -> int:
    return len(line) - len(line.lstrip())


def expand_defaults(text: str) -> str:
    """${NAME:-default} becomes its default. ${NAME} and ${NAME:?error} become nothing."""
    def default(match: re.Match) -> str:
        return match.group(1) or ""
    return re.sub(r"\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-([^}]*)|:?\?[^}]*)?\}", default, text)


def unquote(text: str) -> str:
    return text.strip().strip("\"'")


# ---- 1. firewall rules open to the world ------------------------------------

def said_ok(lines: list[str], index: int) -> bool:
    """A line is a deliberate opening when it, or a comment line just above, says public-ok."""
    if ALLOW_MARK in lines[index]:
        return True
    above = lines[index - 1].lstrip() if index > 0 else ""
    return above.startswith(("#", "//")) and ALLOW_MARK in above


def rule_ports(lines: list[str], index: int) -> list[str] | None:
    """The ports of the terraform rule around a line, or None when there is no
    `ports = "..."` between the braces that enclose it."""
    start = index
    while start > 0 and "{" not in lines[start] and index - start < 12:
        start -= 1
    end = index
    while end < len(lines) - 1 and "}" not in lines[end] and end - index < 12:
        end += 1
    for line in lines[start: end + 1]:
        match = re.search(r'\bports\s*=\s*"([^"]*)"', strip_comment(line))
        if match:
            return [part.strip() for part in match.group(1).split(",")]
    return None


def check_world_cidrs(root: Path, files: list[Path], out: list) -> None:
    for path in files:
        if skipped(root, path, also_not_deployed=True) or path.name == "safety.py":
            continue
        if path.suffix.lower() not in INFRA_SUFFIXES and path.name not in INFRA_NAMES:
            continue
        lines = read_lines(path)
        for index, line in enumerate(lines):
            if WORLD_V4 not in line and WORLD_V6 not in line:
                continue
            where = f"{rel(root, path)}:{index + 1}"
            if not said_ok(lines, index):
                out.append((FAIL, f"{where} opens something to the whole internet. Narrow it, or add a comment with {ALLOW_MARK} and the reason on that line."))
                continue
            if path.suffix == ".tf":
                # In terraform the rule's port is right there, so hold it to the
                # two ports a public demo needs. SSH never qualifies.
                ports = rule_ports(lines, index)
                if ports is None:
                    out.append((FAIL, f"{where} says {ALLOW_MARK}, but the rule's port could not be read. Put ports = \"80\" or \"443\" inside the same braces."))
                    continue
                if any(port not in PUBLIC_PORTS for port in ports):
                    out.append((FAIL, f"{where} opens port {', '.join(ports)} to the whole internet. Only 80 and 443 may be public. {ALLOW_MARK} does not change that."))
                    continue
            out.append((NOTE, f"{where} is open to the whole internet, on purpose: {line.strip()[:100]}"))


# ---- 2, 4 and 6. compose: ports, the gateway, and images --------------------

def host_part(spec: str) -> tuple[str, str]:
    """(host ip, host port) of a short-form port string. An empty ip means every interface."""
    spec = expand_defaults(unquote(spec)).split("/")[0]
    if spec.startswith("["):
        end = spec.find("]")
        rest = spec[end + 2:].split(":") if len(spec) > end + 1 else []
        return spec[: end + 1], rest[0] if len(rest) > 1 else ""
    parts = spec.split(":")
    if len(parts) >= 3:
        return ":".join(parts[:-2]), parts[-2]
    if len(parts) == 2:
        return "", parts[0]
    return "", ""


def is_compose(path: Path, lines: list[str]) -> bool:
    """A compose file by name, or any YAML file with a top-level `services:` key."""
    if COMPOSE_NAME.match(path.name):
        return True
    if path.suffix.lower() not in {".yml", ".yaml"}:
        return False
    return any(re.match(r"^[\"']?services[\"']?\s*:", line) for line in lines)


def parse_compose(lines: list[str]) -> tuple[dict[str, dict], list[tuple[int, str]], list[str]]:
    """What matters about each service, every place this reader could not
    follow as (line number, what it found there), and the other files this one
    pulls in with `include:` or `extends: file:`.

    Each service has: image, builds, build_context, command (it sets a command
    or an entrypoint), volumes, host_network, and ports as (host ip, host port,
    line number, raw line). A `ports:` key is read wherever it appears, so a
    port list inside an anchor that a service merges in is still seen."""
    services: dict[str, dict] = {}
    unreadable: list[tuple[int, str]] = []
    includes: list[str] = []
    stack: list[tuple[int, str]] = []
    index = 0

    def service_for(owner: str) -> dict:
        return services.setdefault(owner, {
            "image": None, "builds": False, "build_context": ".", "command": 0,
            "build_sources": [], "pull_policies": [],
            "volumes": [], "ports": [], "host_network": 0,
        })

    def block_items(start_indent: int) -> list[tuple[int, str, str]]:
        """The items of the block list under a key at start_indent, as
        (line number, item text, raw line). Leaves index after the list."""
        nonlocal index
        items = []
        while index < len(lines):
            raw = lines[index]
            text = strip_comment(raw).rstrip()
            if not text.strip():
                index += 1
                continue
            is_item = text.lstrip().startswith("-")
            if indent_of(text) < start_indent or (indent_of(text) == start_indent and not is_item):
                break
            index += 1
            if not is_item:
                continue
            item_line, item_indent = index, indent_of(text)
            body = text.lstrip()[1:].strip()
            if not body and index < len(lines):
                # A dash alone on its line: the item starts on the next one.
                following = strip_comment(lines[index]).rstrip()
                if following.strip() and indent_of(following) > item_indent:
                    body = following.strip()
                    index += 1
            # A mapping item: gather the lines that belong to it.
            extra = []
            while index < len(lines):
                more = strip_comment(lines[index]).rstrip()
                if not more.strip():
                    index += 1
                    continue
                if indent_of(more) <= item_indent:
                    break
                extra.append(more.strip())
                index += 1
            items.append((item_line, "\n".join([body] + extra), raw))
        return items

    while index < len(lines):
        raw = lines[index]
        line = strip_comment(raw).rstrip()
        index += 1
        match = KEY_LINE.match(line)
        if not match:
            continue
        indent, key, value = len(match.group(1)), match.group(2), match.group(3).strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        keys = [name for _, name in stack]
        stack.append((indent, key))

        if keys[:1] == ["services"] and len(keys) >= 2:
            owner = keys[1]
        elif keys[:1] == ["services"]:
            owner = key
            if value.startswith("{"):
                unreadable.append((index, f"service {key} is written as an inline {{...}} mapping"))
            if value.startswith("*"):
                unreadable.append((index, f"service {key} is a YAML alias"))
            continue
        elif keys:
            owner = ".".join(keys)
        else:
            if key == "include":
                if value.startswith("["):
                    includes += [unquote(item) for item in re.findall(r"\"[^\"]*\"|'[^']*'|[^,\[\]\s]+", value.strip("[]"))]
                elif not value:
                    for _, text, _ in block_items(indent):
                        for part in text.split("\n"):
                            field = re.match(r"^(?:path\s*:\s*)?(\S+)$", part.strip().lstrip("-").strip())
                            if field and not part.strip().startswith(("env_file", "project_directory")):
                                includes.append(unquote(field.group(1)))
                else:
                    includes.append(unquote(value))
            continue
        if key == "file" and keys[-1] == "extends" and value:
            includes.append(unquote(value))
            continue
        service = service_for(owner)
        direct = keys[:1] != ["services"] or len(keys) == 2

        if key == "<<" and value.startswith("*"):
            if owner == "gateway":
                unreadable.append((index, "the gateway inherits a YAML alias"))
            # A merge. Anything it brings in was read where it was written,
            # because `ports:` is read at any depth.
            continue
        if key == "ports":
            value = re.sub(r"^![A-Za-z]+\s*", "", value)
            if value.startswith("*"):
                unreadable.append((index, f"the ports of {owner} come from a YAML alias"))
                continue
            if value.startswith("["):
                text, line_number = value, index
                while "]" not in text and index < len(lines):
                    text += " " + strip_comment(lines[index]).strip()
                    index += 1
                if "]" not in text:
                    unreadable.append((line_number, f"the ports of {owner} are a list that never closes"))
                    continue
                for item in re.findall(r"\"[^\"]*\"|'[^']*'|[^,\[\]\s]+", text[text.find("[") + 1: text.rfind("]")]):
                    service["ports"].append((*host_part(item), line_number, raw.strip()))
                continue
            if value:
                unreadable.append((index, f"the ports of {owner} are not a list"))
                continue
            items = block_items(indent)
            if not items:
                unreadable.append((index, f"the ports of {owner} could not be read"))
            for item_line, text, item_raw in items:
                first = text.split("\n")[0]
                if LONG_PORT_KEYS.match(first):
                    fields = {}
                    for part in text.split("\n"):
                        field = LONG_PORT_KEYS.match(part)
                        if field:
                            fields[field.group(1)] = expand_defaults(unquote(field.group(2)))
                    # No `published` means Docker picks a port, on every interface.
                    service["ports"].append((fields.get("host_ip", ""), fields.get("published", ""), item_line, item_raw.strip()))
                elif first.startswith(("{", "*", "&")):
                    unreadable.append((item_line, f"a port of {owner} is written in a way this check cannot read"))
                else:
                    service["ports"].append((*host_part(first), item_line, item_raw.strip()))
            continue
        if not direct:
            if keys[-1] == "build" and key == "context":
                service["build_context"] = unquote(value) or "."
            continue
        if key == "image" and value:
            service["image"] = (value, index)
        elif key == "build":
            service["builds"] = True
            service["build_sources"].append(unquote(value))
            if value and not value.startswith(("{", "*")):
                service["build_context"] = unquote(value)
        elif key == "pull_policy":
            service["pull_policies"].append(unquote(value))
        elif key == "extends" and owner == "gateway":
            unreadable.append((index, "the gateway extends another service"))
        elif key in ("command", "entrypoint"):
            service["command"] = index
        elif key == "network_mode" and unquote(value) == "host":
            service["host_network"] = index
        elif key == "volumes":
            if value.startswith("["):
                service["volumes"] += [unquote(item) for item in re.findall(r"\"[^\"]*\"|'[^']*'|[^,\[\]\s]+", value.strip("[]"))]
            elif not value:
                service["volumes"] += [unquote(text.split("\n")[0]) for _, text, _ in block_items(indent)]
    return services, unreadable, includes


def image_problem(image: str) -> str:
    image = expand_defaults(unquote(image))
    if not image or "$" in image or "@sha256:" in image:
        return ""
    last = image.rsplit("/", 1)[-1]
    if ":" not in last:
        return "has no version tag"
    tag = last.rsplit(":", 1)[1]
    if tag.lower() in MOVING_TAGS:
        return f"uses the moving tag {tag}"
    return ""


def compose_files_in(root: Path, files: list[Path]) -> list[tuple[Path, list[str]]]:
    found = []
    for path in files:
        if skipped(root, path) or path.suffix.lower() not in {".yml", ".yaml"}:
            continue
        lines = read_lines(path)
        if is_compose(path, lines):
            found.append((path, lines))
    return found


def has_gateway_service(root: Path, files: list[Path]) -> bool:
    """True when any compose file in the repo has a service named gateway.
    The audit asks, so it holds such a repo to the gateway's own rules."""
    return any("gateway" in parse_compose(lines)[0] for _, lines in compose_files_in(root, files))


def check_compose(root: Path, files: list[Path], out: list) -> None:
    compose_files = compose_files_in(root, files)
    known = {path.resolve() for path, _ in compose_files}
    uses_build_at_root = False
    parsed = [(path, lines, *parse_compose(lines)) for path, lines in compose_files]
    # One gateway anywhere in the repo means every service trusts it, so the
    # rule holds in every compose file, an override or a debug file included.
    repo_has_gateway = any("gateway" in services for _, _, services, _, _ in parsed)

    for path, lines, services, unreadable, includes in parsed:
        name = rel(root, path)
        text = "\n".join(lines)
        has_gateway = "gateway" in services
        is_public_file = ".public." in path.name

        for line_number, what in unreadable:
            out.append((FAIL, f"{name}:{line_number} {what}, so this check cannot tell which ports it publishes. Write each service's ports as a plain list."))
        for index, raw in enumerate(lines):
            if OPEN_BRIDGE.search(strip_comment(raw)):
                out.append((FAIL, f"{name}:{index + 1} sets a bridge option that lets another machine with a route reach a container directly, whatever address its port is published on. Leave the network's gateway mode at its default."))
        for target in includes:
            target_path = (path.parent / target).resolve()
            if target_path not in known:
                out.append((FAIL, f"{name} pulls in {target}, which this check did not read. Keep every service in a compose file inside the repo."))

        for owner, service in services.items():
            if service["host_network"]:
                out.append((FAIL, f"{name}:{service['host_network']} {owner} uses the host network, so every port it opens is on the host. Use the internal network."))

            if service["builds"] and service["build_context"].rstrip("/") in {".", ""}:
                uses_build_at_root = True

            if service["image"] and not service["builds"]:
                image, line_number = service["image"]
                problem = image_problem(image)
                if problem:
                    out.append((FAIL, f"{name}:{line_number} {owner}'s image {unquote(image)} {problem}. Pin it to a version, so every deploy runs the same bits."))

            for ip, port, line_number, raw in service["ports"]:
                where = f"{name}:{line_number}"
                port_text = f"port {port}" if port else "a port"
                marked = ALLOW_MARK in raw
                if is_public_file:
                    if owner != "gateway" or port not in PUBLIC_PORTS:
                        out.append((FAIL, f"{where} {owner} publishes {port_text} in the public file. Only the gateway may, and only 80 and 443."))
                    elif marked:
                        out.append((NOTE, f"{where} the gateway publishes {port_text} to the internet in public mode, on purpose"))
                    else:
                        out.append((FAIL, f"{where} publishes {port_text} to the internet. Add a comment with {ALLOW_MARK} and the reason on that line."))
                elif repo_has_gateway and owner != "gateway":
                    # Before any exception. A service behind the gateway does
                    # no auth of its own, so no comment can make its port safe.
                    out.append((FAIL, f"{where} {owner} publishes {port_text}. Only the gateway may, and {ALLOW_MARK} does not change that: this service trusts the gateway to check the key. Reach it through the gateway, or with docker compose exec."))
                elif ip not in LOOPBACK and not repo_has_gateway:
                    # A local demo. No gateway means no key check anywhere, so
                    # no comment can make an open port safe.
                    out.append((FAIL, f"{where} {owner} publishes {port_text} on every network interface, and this repo has no gateway to check a key. Bind it to 127.0.0.1. {ALLOW_MARK} does not open it: if another machine has to reach the demo, put it behind the gateway."))
                elif ip not in LOOPBACK:
                    if marked:
                        out.append((NOTE, f"{where} {owner} publishes {port_text} beyond this machine, on purpose: {raw[:100]}"))
                    else:
                        out.append((FAIL, f"{where} {owner} publishes {port_text} on every network interface. Bind it to 127.0.0.1, or add a comment with {ALLOW_MARK} and the reason on that line."))

        if has_gateway:
            # The gateway has to be the standard one: Caddy, its own config,
            # nothing substituted. A swapped gateway would pass every other check.
            gateway = services["gateway"]
            if gateway["command"]:
                out.append((FAIL, f"{name}:{gateway['command']} the gateway sets a command or an entrypoint. It must run Caddy with the standard Caddyfile and nothing else."))
            if gateway["image"] and unquote(gateway["image"][0]) != GATEWAY_IMAGE:
                out.append((FAIL, f"{name}:{gateway['image'][1]} the gateway must use the reviewed Caddy image {GATEWAY_IMAGE}."))
            if gateway["image"] and name != "docker-compose.yml":
                # The audit compares the image in docker-compose.yml with the
                # pinned one. A second file that names an image would win when
                # compose merges the two, and nothing would have compared it.
                out.append((FAIL, f"{name}:{gateway['image'][1]} sets the gateway's image. Only docker-compose.yml may, where the audit compares it with the pinned one."))
            if name == "docker-compose.yml":
                if gateway["build_sources"] != [GATEWAY_BUILD] or gateway["pull_policies"] != ["build"]:
                    out.append((FAIL, f"{name} must build the gateway from {GATEWAY_BUILD} with pull_policy: build."))
                if not reviewed_build(root):
                    out.append((FAIL, "deploy/caddy-build differs from the reviewed build. It must hold exactly Dockerfile, go.mod and go.sum, as the skill has them. Remove any other file there, a .DS_Store included, and restore those three from the skill."))
            elif gateway["builds"] or gateway["pull_policies"]:
                out.append((FAIL, f"{name} overrides the gateway build or pull policy. Only docker-compose.yml may set them."))
            if gateway["volumes"] and not any(volume.startswith(GATEWAY_MOUNT) for volume in gateway["volumes"]):
                out.append((FAIL, f"{name} mounts something other than ./deploy/gateway at /etc/caddy in the gateway. It must read the standard Caddyfile."))
            if not is_public_file:
                if not gateway["image"] or not gateway["volumes"]:
                    out.append((FAIL, f"{name} defines a gateway with no image or no volumes. Copy the gateway service from the template."))
                if "${DEMO_API_KEY:?" not in text:
                    out.append((FAIL, f"{name} lets the gateway start without a key. Pass it as ${{DEMO_API_KEY:?...}} so compose refuses to start with none."))

    if uses_build_at_root:
        # .env always. .local/ when this repo keeps its deploy keypair there,
        # which its .gitignore says.
        wanted = [".env"]
        if {".local", ".local/"} & {line.strip() for line in read_lines(root / ".gitignore")}:
            wanted.append(".local")
        ignored = {line.strip().rstrip("/") for line in read_lines(root / ".dockerignore")}
        missing = [entry for entry in wanted if entry not in ignored]
        if missing:
            out.append((FAIL, f".dockerignore does not list {' and '.join(missing)}, and a service builds from the repo root. Without it, secrets on this machine are copied into the image."))


def check_dockerfiles(root: Path, files: list[Path], out: list) -> None:
    for path in files:
        name = path.name
        if not (name == "Dockerfile" or name.endswith(".Dockerfile") or name.startswith("Dockerfile.")):
            continue
        if skipped(root, path):
            continue
        stages: set[str] = set()
        for index, raw in enumerate(read_lines(path)):
            match = re.match(r"^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?", raw, re.IGNORECASE)
            if not match:
                continue
            image, stage = match.group(1), match.group(2)
            if image.lower() != "scratch" and image.lower() not in stages:
                problem = image_problem(image)
                if problem:
                    out.append((FAIL, f"{rel(root, path)}:{index + 1} base image {image} {problem}. Pin it to a version."))
            if stage:
                stages.add(stage.lower())


# ---- 3. terraform -----------------------------------------------------------

def hcl_blocks(text: str, kind: str) -> list[tuple[str, str, int]]:
    """(name, body, line number) of every `resource "<kind>" "<name>" { ... }`."""
    blocks = []
    for match in re.finditer(rf'resource\s+"{kind}"\s+"([^"]+)"\s*\{{', text):
        depth, position, quoted = 1, match.end(), False
        while position < len(text) and depth:
            char = text[position]
            if char == '"' and text[position - 1] != "\\":
                quoted = not quoted
            elif not quoted:
                depth += char == "{"
                depth -= char == "}"
            position += 1
        blocks.append((match.group(1), text[match.end(): position], text.count("\n", 0, match.start()) + 1))
    return blocks


def check_terraform(root: Path, files: list[Path], out: list) -> None:
    instances = firewalls = attached = 0
    texts = []
    for path in files:
        if path.suffix != ".tf" or skipped(root, path, also_not_deployed=True):
            continue
        texts.append((rel(root, path), strip_hcl_comments("\n".join(read_lines(path)))))
    # Every firewall in the repo, so an instance in one file may name a
    # firewall from another.
    firewall_names = {label for _, text in texts for label, _, _ in hcl_blocks(text, "linode_firewall")}
    for name, text in texts:
        for label, body, line_number in hcl_blocks(text, "linode_firewall"):
            firewalls += 1
            where = f"{name}:{line_number} firewall {label}"
            if not re.search(r'inbound_policy\s*=\s*"DROP"', body):
                out.append((FAIL, f'{where} does not set inbound_policy = "DROP". Without it, every port no rule names is open.'))
            if re.search(r"\bdisabled\s*=\s*true\b", body):
                out.append((FAIL, f"{where} is disabled. A disabled firewall filters nothing."))
            if not re.search(r"\btags\s*=", body):
                out.append((FAIL, f"{where} has no tags. make destroy finds what to delete by tag."))
            if re.search(r"\b(linodes|nodebalancers|interfaces)\s*=\s*\[[^\]]*\S[^\]]*\]", body):
                attached += 1
        for label, body, line_number in hcl_blocks(text, "linode_instance"):
            instances += 1
            if not re.search(r"\btags\s*=", body):
                out.append((FAIL, f"{name}:{line_number} instance {label} has no tags. make destroy finds what to delete by tag."))
            assigned = re.search(r"\bfirewall_id\s*=\s*([^\n]*)", body)
            expression = assigned.group(1).strip() if assigned else ""
            conversion = re.fullmatch(r"tonumber\(\s*(.*?)\s*\)", expression)
            named = re.fullmatch(r"linode_firewall\.([A-Za-z0-9_-]+)\.id", conversion.group(1) if conversion else expression)
            if not assigned:
                out.append((FAIL, f"{name}:{line_number} instance {label} is not created with firewall_id. It is online before a firewall is attached, and stays that way if attaching fails. Create the firewall first and set firewall_id on the instance."))
            elif named and named.group(1) in firewall_names:
                attached += 1
            else:
                # null, a number, a variable: none of them is a firewall this
                # check looked at.
                out.append((FAIL, f"{name}:{line_number} instance {label} sets firewall_id to something this check cannot tie to a firewall in this repo. Write it as linode_firewall.<name>.id, so the firewall checked here is the one attached."))
        if re.search(r'resource\s+"linode_firewall_device"', text):
            attached += 1
        for label, _, line_number in hcl_blocks(text, "linode_lke_cluster"):
            out.append((WARN, f"{name}:{line_number} LKE cluster {label}: these checks cover instances and firewalls only. Check the cluster's NodeBalancers and firewall by hand."))
    if instances and not firewalls:
        out.append((FAIL, "terraform creates an instance and no linode_firewall. A new instance with no firewall is open on every port."))
    elif instances and not attached:
        out.append((FAIL, "terraform creates a firewall and attaches it to nothing. Give it linodes = [the instance's id]."))


# ---- 4. the key -------------------------------------------------------------

def looks_like_a_secret(value: str) -> bool:
    value = unquote(value)
    if len(value) < 24 or not re.fullmatch(r"[A-Za-z0-9+/=_-]+", value):
        return False
    return bool(re.search(r"[0-9]", value)) and bool(re.search(r"[A-Za-z]", value)) and len(set(value)) >= 12


def check_env_example(root: Path, files: list[Path], out: list) -> None:
    for path in files:
        if not path.name.endswith(".env.example") or skipped(root, path):
            continue
        for index, raw in enumerate(read_lines(path)):
            match = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", raw)
            if not match:
                continue
            name, value = match.group(1), strip_comment(match.group(2)).strip()
            where = f"{rel(root, path)}:{index + 1}"
            if name == "DEMO_API_KEY" and value:
                out.append((FAIL, f"{where} DEMO_API_KEY has a value. Leave it empty: make env writes a new key into .env."))
            elif name in OPERATOR_ONLY and value:
                out.append((FAIL, f"{where} sets {name}. That is for the person running make to say, each time, and .env.example is copied to .env on a first deploy. Remove the line."))
            elif re.search(r"(KEY|TOKEN|SECRET|PASSWORD|PASSWD)$", name) and looks_like_a_secret(value):
                out.append((FAIL, f"{where} {name} looks like a real secret. .env.example is committed: leave the value empty."))


# ---- 5. files that must not be in the repo ----------------------------------

def check_sizes(root: Path, files: list[Path], out: list) -> None:
    """A config file larger than this check reads would count as empty here and
    still be deployed. Say so instead."""
    for path in files:
        if skipped(root, path):
            continue
        name = path.name
        is_config = (
            path.suffix.lower() in CONFIG_SUFFIXES or name in CONFIG_NAMES or name.endswith((".env.example", ".tf.json"))
            or name == "Dockerfile" or name.endswith(".Dockerfile") or name.startswith("Dockerfile.")
        )
        if not is_config:
            continue
        try:
            with path.open("rb") as stream:
                too_large = os.fstat(stream.fileno()).st_size > MAX_BYTES
        except OSError:
            too_large = True
        if too_large:
            out.append((FAIL, f"{rel(root, path)} is larger than {MAX_BYTES // 1_000_000} MB or could not be read, so this check did not read it. A config file that size is not one a person wrote."))


def check_committed(root: Path, files: list[Path], in_git: bool, out: list, staged: bool = False) -> None:
    if not in_git and not staged:
        out.append((WARN, "this is not a git repository, so the check for secret files in git was skipped."))
    for path in files if in_git else []:
        parts = path.relative_to(root).parts
        name = path.name
        where = rel(root, path)
        if name == ".env" or (name.startswith(".env.") and not name.endswith((".example", ".sample", ".template"))):
            out.append((FAIL, f"{where} is in the repo and not gitignored. It holds the key. Remove it from git and make a new key."))
        elif name.endswith(".tfstate") or ".tfstate." in name:
            out.append((FAIL, f"{where} is in the repo and not gitignored. Terraform state holds resource ids and addresses. Remove it from git."))
        elif name.endswith(TFVARS_SUFFIXES):
            out.append((FAIL, f"{where} is in the repo and not gitignored. Keep values in .env and let deploy.sh write the tfvars."))
        elif ".local" in parts[:-1]:
            out.append((FAIL, f"{where} is in the repo and not gitignored. .local/ holds the deploy keypair."))
        elif name in PRIVATE_KEY_NAMES:
            out.append((FAIL, f"{where} is a private key in the repo. Remove it from git and make a new one."))
        elif private_key_file(path):
            out.append((FAIL, f"{where} is a private key in the repo. Remove it from git and make a new one."))
        elif name == ".envrc" and re.search(r"(?m)^\s*(export\s+)?(LINODE_TOKEN|DEMO_API_KEY)\s*=\s*\S", "\n".join(read_lines(path))):
            out.append((FAIL, f"{where} sets a token or the key, and it is not gitignored. Add .envrc to .gitignore."))
    ignored = {line.strip() for line in read_lines(root / ".gitignore")}
    if ".env" not in ignored:
        out.append((FAIL, ".gitignore has no line for .env. The key lives there."))
    if any(f.suffix == ".tf" for f in files) and not ({"*.tfstate", "*.tfstate*", "terraform.tfstate"} & ignored):
        out.append((FAIL, ".gitignore has no line for *.tfstate, and this repo has terraform."))


def run(root: Path, staged: bool = False) -> list[tuple[str, str]]:
    """Every finding as (level, message). Levels are FAIL, WARN and NOTE.
    staged is for a directory --copy-to made: it is read as it lies, with no
    help from git."""
    root = root.resolve()
    files, in_git = tracked_files(root, use_git=not staged)
    out: list[tuple[str, str]] = []
    check_sizes(root, files, out)
    check_world_cidrs(root, files, out)
    check_compose(root, files, out)
    check_dockerfiles(root, files, out)
    check_terraform(root, files, out)
    check_env_example(root, files, out)
    check_committed(root, files, in_git, out, staged)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Static safety checks for an Akamai Cloud demo repo. Read-only.")
    parser.add_argument("root", nargs="?", type=Path, default=Path.cwd(), help="the repo. Default: the current directory")
    parser.add_argument("--quiet", action="store_true", help="leave out the notes about deliberate openings. Problems are still printed")
    parser.add_argument("--copy-to", type=Path, metavar="DIR", help="copy the files make deploy may send to the node into DIR, which must be empty or absent, and check nothing")
    parser.add_argument("--staged", action="store_true", help="the directory is a stage --copy-to made: read every file in it, without asking git")
    parser.add_argument("--digest", action="store_true", help="print one hash of everything in the directory, and check nothing")
    parser.add_argument("--check-plan", nargs=4, metavar=("MODE", "ADMIN_CIDRS", "REGION", "TYPE"),
                        help="check effective firewall and instance settings in terraform show -json on stdin")
    args = parser.parse_args()
    if args.check_plan:
        try:
            problem = check_deploy_plan(json.load(sys.stdin), *args.check_plan)
        except (ValueError, KeyError, TypeError, AttributeError, StopIteration):
            problem = "missing or unreadable firewall or instance settings in the saved plan"
        if problem:
            print(f"safety: {problem}", file=sys.stderr)
            return 1
        return 0
    root = args.root
    if not root.is_dir():
        print(f"safety: {root} is not a directory", file=sys.stderr)
        return 2
    if args.digest:
        try:
            print(tree_digest(root))
        except (OSError, ValueError) as error:
            print(f"safety: could not verify the stage: {error}", file=sys.stderr)
            return 2
        return 0
    if args.copy_to:
        target = args.copy_to
        if target.exists() and any(target.iterdir()):
            print(f"safety: {target} is not empty", file=sys.stderr)
            return 2
        # Only what git lists. A walk of the directory would pick up files
        # that a nested or a personal ignore rule keeps out of git.
        files, in_git = tracked_files(root.resolve())
        if not in_git:
            print("safety: git could not list this repo's files, so nothing was staged. make deploy sends only what git lists.", file=sys.stderr)
            return 2
        names = deploy_manifest(root, files)
        for name in names:
            destination = target / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(root.resolve() / name, destination)
        # rsync preserves directory modes. Containers running as another UID
        # need the source directories' read and search bits on their bind mounts.
        for parent, dirs, _ in os.walk(target):
            for name in dirs:
                directory = Path(parent) / name
                source = root / directory.relative_to(target)
                directory.chmod(0o700 | (source.stat().st_mode & 0o055))
        print(f"safety: {len(names)} files staged for the node")
        return 0
    findings = run(root, staged=args.staged)
    for level in (WARN, FAIL) if args.quiet else (NOTE, WARN, FAIL):
        for found, message in findings:
            if found == level:
                print(f"[{level}] {message}")
    failures = sum(1 for found, _ in findings if found == FAIL)
    if failures:
        print(f"safety: {failures} problem(s). Fix them before anything is deployed.")
        return 1
    print("safety: no problems found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

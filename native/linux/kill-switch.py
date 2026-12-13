"""Privileged, session-scoped nftables controller. Run embedded with python3 -ISu.
The only input is the parent's private pipe. EOF never releases the block.
"""

import fcntl
import http.client
import ipaddress
import json
import os
import re
import secrets
import signal
import socket
import ssl
import stat
import struct
import subprocess
import sys
import time

TABLE = "inet ultimavless_ks"
CHAIN = "guard_v1_" + str(int(os.environ.get("PKEXEC_UID", os.environ.get("SUDO_UID", os.getuid()))))
TUN_NAME, TUN_ADDR = sys.argv[1:3]


def tool(name):
    for directory in ("/usr/sbin", "/usr/bin", "/sbin", "/bin"):
        path = os.path.join(directory, name)
        if os.access(path, os.X_OK):
            return path
    # Report missing utilities through the controller's startup protocol.
    return "/usr/bin/" + name


NFT = tool("nft")
IP = tool("ip")


def dhcp_owners():
    # Only dedicated system accounts may renew leases alongside root.
    owners = {0}
    with open("/etc/passwd", encoding="utf-8", errors="replace") as users:
        for line in users:
            fields = line.split(":")
            if (len(fields) >= 3 and fields[0] in ("systemd-network", "dhcpcd", "_dhcpcd")
                    and fields[2].isdigit() and 0 < int(fields[2]) < 1000):
                owners.add(int(fields[2]))
    return "{ " + ", ".join(map(str, sorted(owners))) + " }" if len(owners) > 1 else "0"


DHCP_OWNERS = dhcp_owners()


def run(*args, data=None):
    return subprocess.run(args, input=data, text=True, capture_output=True,
                          check=True, timeout=5).stdout


def owned():
    # A missing table and a failed listing are different. Never replace or
    # delete a namesake table belonging to another user or firewall.
    tables = json.loads(run(NFT, "-j", "list", "tables"))["nftables"]
    if not any(t.get("family") == "inet" and t.get("name") == "ultimavless_ks"
               for t in (item.get("table", {}) for item in tables)):
        return False
    entries = json.loads(run(NFT, "-j", "list", "table", *TABLE.split()))["nftables"]
    chains = [item["chain"] for item in entries if "chain" in item]
    if (len(chains) != 1 or chains[0].get("name") != CHAIN
            or chains[0].get("hook") != "output" or chains[0].get("policy") != "drop"):
        raise ValueError("foreign table")
    return True


def replace(extra="", *, initial=False):
    # All changes, including removal of the old endpoint, commit in one
    # netlink batch. No established-flow exemption or userspace cleanup timer.
    exists = owned()
    if not initial and not exists:
        raise ValueError("missing block")
    delete = f"delete table {TABLE}\n" if exists else ""
    run(NFT, "-f", "-", data=delete + f"""create table {TABLE}
add chain {TABLE} {CHAIN} {{ type filter hook output priority 100; policy drop; }}
add rule {TABLE} {CHAIN} meta oifname "lo" accept
add rule {TABLE} {CHAIN} meta skuid {DHCP_OWNERS} meta nfproto ipv4 udp sport 68 udp dport 67 accept
add rule {TABLE} {CHAIN} meta skuid {DHCP_OWNERS} meta nfproto ipv6 udp sport 546 udp dport 547 accept
add rule {TABLE} {CHAIN} ip6 hoplimit 255 icmpv6 type {{ nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert }} accept
""" + "".join(f"add rule {TABLE} {CHAIN} {rule} accept\n" for rule in extra.splitlines()))


def tun_index():
    # Bind by kernel index, never just a name that another device can reuse.
    for _ in range(20):
        links = json.loads(run(IP, "-j", "-d", "address", "show"))
        for link in links:
            if link["ifname"] != TUN_NAME:
                continue
            info = link.get("linkinfo", {})
            if info.get("info_kind") != "tun" or info.get("info_data", {}).get("type") != "tun":
                raise ValueError("not a TUN device")
            if "UP" in link["flags"] and any(
                    a.get("local") == TUN_ADDR for a in link.get("addr_info", [])):
                return int(link["ifindex"])
        time.sleep(0.1)
    raise ValueError("TUN not ready")


def destination(address):
    return ("ip6" if address.version == 6 else "ip") + " daddr " + str(address)


def address_of(value):
    # Zone identifiers are not part of an nft address literal.
    if not isinstance(value, str) or "%" in value:
        raise ValueError("invalid address")
    return ipaddress.ip_address(value)


def skip_name(packet, offset):
    while offset < len(packet):
        size = packet[offset]
        if not size:
            return offset + 1
        if size & 0xC0 == 0xC0:
            if offset + 1 >= len(packet):
                raise ValueError("short pointer")
            return offset + 2
        if size > 63:
            raise ValueError("invalid label")
        offset += size + 1
    raise ValueError("short name")


def answer(packet, question, kind):
    ident, flags, questions, answers = struct.unpack_from("!4H", packet)
    if (ident or flags & 0xFA0F != 0x8000 or questions != 1
            or not packet.startswith(question, 12)):
        raise ValueError("invalid DNS reply")
    pos = 12 + len(question)
    for _ in range(answers):
        pos = skip_name(packet, pos)
        typ, cls, _, size = struct.unpack_from("!HHIH", packet, pos)
        pos += 10
        if pos + size > len(packet):
            raise ValueError("short reply")
        if cls == 1 and typ == kind and size == (4 if kind == 1 else 16):
            return str(ipaddress.ip_address(packet[pos:pos + size]))
        pos += size
    return ""


def routable(address):
    # Ask the kernel for a route without sending probe traffic.
    try:
        routes = json.loads(run(IP, "-j", "route", "get", address))
    except subprocess.CalledProcessError:
        return False
    return any(r.get("dev") and r["dev"] != TUN_NAME
               and r.get("type", "unicast") == "unicast" for r in routes)


def resolve(host, resolver):
    # Only a marked socket to this numeric resolver can leave the host.
    # No system lookup, proxy environment, redirect or plaintext fallback.
    labels = host.rstrip(".").split(".")
    if len(host) > 253 or not all(re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", s) for s in labels):
        raise ValueError("invalid hostname")
    name = b"".join(bytes([len(s)]) + s.encode("ascii") for s in labels) + b"\0"
    mark = secrets.randbelow(0x7ffffffe) + 1
    context = ssl.create_default_context()
    replace(f"meta skuid 0 meta mark {mark} {destination(resolver)} tcp dport 443")
    try:
        # A slow response must not stall a pending disconnect indefinitely.
        signal.alarm(12)
        for kind in (1, 28):
            question = name + struct.pack("!HH", kind, 1)
            query = struct.pack("!6H", 0, 0x100, 1, 0, 0, 0) + question
            family = socket.AF_INET6 if resolver.version == 6 else socket.AF_INET
            with socket.socket(family) as sock:
                sock.settimeout(4)
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_MARK, mark)
                sock.connect((str(resolver), 443))
                with context.wrap_socket(sock, server_hostname=str(resolver)) as tls:
                    conn = http.client.HTTPSConnection(str(resolver), 443, context=context)
                    conn.sock = tls
                    conn.request("POST", "/dns-query", query, {
                        "Accept": "application/dns-message",
                        "Content-Type": "application/dns-message",
                    })
                    with conn.getresponse() as response:
                        if response.status != 200:
                            raise ValueError("DoH failed")
                        result = answer(response.read(65536), question, kind)
                        if result and routable(result):
                            return result
        return ""
    finally:
        signal.alarm(0)
        replace()


def command(op, *args):
    if op == "status":
        return "active" if owned() else "off"
    if op == "unlock":
        if owned():
            run(NFT, "delete", "table", *TABLE.split())
    elif op == "lock":
        replace(initial=True)
    elif op == "resolve":
        return resolve(args[0], address_of(args[1]))
    elif op in ("allow", "attach"):
        address, port = address_of(args[0]), int(args[1])
        if not 1 <= port <= 65535:
            raise ValueError("invalid port")
        # Linux TUN Xray runs as root under PolicyKit. Desktop applications
        # must not be able to use even the endpoint exception.
        rule = f"meta skuid 0 {destination(address)} meta l4proto {{ tcp, udp }} th dport {port}"
        if op == "attach":
            rule += f"\nmeta oif {tun_index()}"
        replace(rule)
    else:
        raise ValueError("invalid operation")
    return "ok"


def timeout(*_):
    raise TimeoutError("DoH timeout")


def main():
    signal.signal(signal.SIGALRM, timeout)
    # Never unlink the inode while other controllers may be waiting on it.
    flags = os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW
    fd = os.open("/run/ultimavless-kill-switch.lock", flags, 0o600)
    with os.fdopen(fd, "r+b") as lock:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise PermissionError("unsafe controller lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A failed preflight has not touched the firewall.
        for utility in (NFT, IP):
            if not os.access(utility, os.X_OK):
                raise FileNotFoundError(utility)
        owned()
        print("ready", flush=True)
        def terminate(*_):
            raise SystemExit(0)

        signal.signal(signal.SIGTERM, terminate)
        try:
            for line in sys.stdin:
                try:
                    reply = command(*json.loads(line))
                except Exception as error:
                    reply = diagnostic(error)
                print(reply, flush=True)
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            # Never re-create a removed table or release the block on EOF.
            if owned():
                replace()


def diagnostic(error):
    # No hostnames, firewall input or subprocess output cross this boundary.
    code = getattr(error, "errno", None) or getattr(error, "returncode", 0)
    return f"error:{type(error).__name__}:{code}"


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(diagnostic(error), flush=True)
        sys.exit(1)

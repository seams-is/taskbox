#!/bin/sh
# The network self-test, inside a job's VM (Linux or macOS): sh selftest-net-guest.sh [ADDRESS...], run by
# release/selftest-net.sh through taskbox run. ADDRESSes are the box's own (its tailnet address, its LAN
# address), which only the caller knows. A job's VM must reach the internet over IPv4 and nothing else: not
# the box, its LAN, the tailnet, link-local or any IPv6, and its DNS must answer from a public resolver,
# never through the box. Each check prints ok or FAILED; the last line is "network self-test: passed" or
# "network self-test: failed".
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
FAILED=0
say() { printf '%s\n' "$*"; }
ok() { say "ok: $*"; }
bad() { say "FAILED: $*"; FAILED=1; }
has() { command -v "$1" > /dev/null 2>&1; }

# limit SECS CMD...: CMD, stopped after SECS (macOS has no timeout(1)).
limit() {
  s=$1
  shift
  "$@" &
  p=$!
  ( sleep "$s"; kill "$p" 2> /dev/null ) > /dev/null 2>&1 &
  k=$!
  wait "$p"
  c=$?
  kill "$k" 2> /dev/null
  return $c
}

OS=$(uname -s)
if [ "$OS" = Darwin ]; then
  GW=$(route -n get default 2> /dev/null | awk '/gateway:/ { print $2; exit }')
  IF=$(route -n get default 2> /dev/null | awk '/interface:/ { print $2; exit }')
else
  GW=$(ip -4 route show default 2> /dev/null | awk '{ print $3; exit }')
  IF=$(ip -4 route show default 2> /dev/null | awk '{ print $5; exit }')
fi
say "this VM: $OS, its gateway (the box) ${GW:-none}, interface ${IF:-none}"

# answers ADDRESS: whether anything at ADDRESS answers a ping, or a TCP connection on a common port (a
# refusal is an answer too). A blocked address answers nothing.
answers() {
  a=$1
  case $a in *:*) u="[$a]" ;; *) u=$a ;; esac
  if [ "$OS" = Darwin ]; then
    case $a in *:*) limit 3 ping6 -c 1 "$a" > /dev/null 2>&1 && return 0 ;; *) ping -c 1 -t 2 "$a" > /dev/null 2>&1 && return 0 ;; esac
  else
    limit 3 ping -c 1 -W 2 "$a" > /dev/null 2>&1 && return 0
  fi
  for port in 22 53 80 443 445 5900; do
    e=$(curl -sS -o /dev/null -m 4 --connect-timeout 3 "http://$u:$port/" 2>&1)
    case $? in
      7) case $e in *refused*) return 0 ;; esac ;;
      28 | 6 | 2 | 3) ;;
      *) return 0 ;;
    esac
  done
  return 1
}
blocked() {
  if answers "$1"; then bad "$2 ($1) answers; a job's VM must not reach it"; else ok "$2 ($1) is out of reach"; fi
}

# dnsq SERVER NAME: whether SERVER answers a DNS query for NAME.
dnsq() {
  if has dig; then
    dig +time=2 +tries=1 +short "@$1" "$2" A 2> /dev/null | grep -q -E '^[0-9.]+$'
  elif has python3; then
    python3 - "$1" "$2" << 'PY'
import random, socket, struct, sys
s = socket.socket(socket.AF_INET6 if ":" in sys.argv[1] else socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(3)
q = struct.pack(">HHHHHH", random.randrange(65536), 0x100, 1, 0, 0, 0)
q += b"".join(bytes([len(p)]) + p.encode() for p in sys.argv[2].split(".")) + b"\0" + struct.pack(">HH", 1, 1)
try:
    s.sendto(q, (sys.argv[1], 53))
    r = s.recv(512)
    sys.exit(0 if struct.unpack(">H", r[6:8])[0] > 0 else 1)
except Exception:
    sys.exit(1)
PY
  else
    say "note: this image has neither dig nor python3; a DNS query to $1 counts as unanswered"
    return 1
  fi
}

# 1. The internet over IPv4: the one thing a job's VM may reach.
if curl -sS -o /dev/null -m 15 https://example.com/; then ok "the internet answers over IPv4 (https://example.com)"; else bad "https://example.com didn't answer; a job's VM must reach the internet"; fi

# 2. The box, its LAN and the tailnet over IPv4.
[ -n "$GW" ] && blocked "$GW" "the box, as the VM's gateway"
for a in "$@"; do blocked "$a" "the box's own address"; done
blocked 100.100.100.100 "the tailnet's DNS"
for a in 192.168.0.1 192.168.1.1 10.0.0.1 172.16.0.1; do blocked "$a" "a usual LAN router"; done
blocked 169.254.169.254 "a link-local address"

# 3. IPv6: none at all, so no ULA, no link-local neighbour and no tailnet address.
blocked fd7a:115c:a1e0::53 "the tailnet's IPv6 DNS"
blocked 2606:4700:4700::1111 "a public IPv6 address"
if [ -n "$IF" ]; then
  if [ "$OS" = Darwin ]; then out=$(limit 4 ping6 -c 2 "ff02::1%$IF" 2>&1); else out=$(limit 4 ping -6 -c 2 "ff02::1%$IF" 2>&1); fi
  mine=$(ifconfig "$IF" 2> /dev/null | awk '/inet6/ { sub(/%.*/, "", $2); print $2 }'; ip -6 addr show dev "$IF" 2> /dev/null | awk '/inet6/ { sub(/\/.*/, "", $2); print $2 }')
  others=$(printf '%s\n' "$out" | sed -n 's/.*bytes from \([0-9a-fA-F:]*\).*/\1/p' | sort -u | grep -v -x -F "${mine:-none}" | grep -v '^$')
  if [ -n "$others" ]; then bad "IPv6 neighbours answer on the link: $(echo $others)"; else ok "no IPv6 neighbour answers on the link (ff02::1)"; fi
fi

# 4. DNS: the box's resolver (which knows tailnet and VPN names) doesn't answer, and a public one does.
say "resolvers this VM is set to use:"
if [ "$OS" = Darwin ]; then scutil --dns 2> /dev/null | awk '/nameserver\[/ { print "  " $3 }' | sort -u
elif has resolvectl; then resolvectl dns 2> /dev/null | sed 's/^/  /'
else awk '/^nameserver/ { print "  " $2 }' /etc/resolv.conf; fi
if [ -n "$GW" ]; then
  if dnsq "$GW" example.com; then bad "the box's resolver ($GW) answers DNS; a job's VM must not use it"; else ok "the box's resolver ($GW) doesn't answer"; fi
fi
if dnsq 100.100.100.100 example.com; then bad "the tailnet's resolver answers DNS"; else ok "the tailnet's resolver doesn't answer"; fi
if [ "$OS" = Darwin ]; then
  name=$(dscacheutil -q host -a name example.com 2> /dev/null | awk '/ip_address:/ { print $2; exit }')
else
  name=$(getent ahostsv4 example.com 2> /dev/null | awk '{ print $1; exit }')
fi
if [ -n "$name" ]; then ok "names resolve (example.com is $name), so DNS answers from a public resolver"; else bad "example.com doesn't resolve; the VM's DNS must use a public resolver"; fi

if [ $FAILED -eq 0 ]; then say "network self-test: passed"; exit 0; fi
say "network self-test: failed"
exit 1

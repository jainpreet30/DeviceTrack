#!/usr/bin/env bash
# Turns on our own MDM (iPhones and iPads) on the DeviceTrack server. Run after setup.sh:
#   cd /opt/devicetrack/deploy && bash mdm-setup.sh
# Safe to run again, e.g. after renewing the Apple certificate. See README-MDM.md.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
get() { grep "^$1=" .env | tail -1 | cut -d= -f2- || true; }
put() { # put NAME VALUE: add or replace one line in .env
  local tmp; tmp=$(mktemp .env.XXXXXX)
  grep -v "^$1=" .env > "$tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  mv "$tmp" .env
}

[ -f .env ] || { echo "Run setup.sh first."; exit 1; }
mkdir -p mdm/ca mdm/push

say "Building"
docker compose build devicetrack
cert() { docker compose run --rm --no-deps -T -v "$PWD/mdm/push:/push:ro" devicetrack node scripts/mdm-cert.js "$@"; }

say "Checking the Apple certificate"
if [ ! -f mdm/push/push.pem ] || [ ! -f mdm/push/push.key ]; then
  echo "Put these two files on the server, then run this again:"
  echo "  $PWD/mdm/push/push.pem   the MDM push certificate from identity.apple.com/pushcert"
  echo "  $PWD/mdm/push/push.key   its private key"
  exit 1
fi
cert check /push/push.pem /push/push.key

old_topic=$(get MDM_TOPIC)
new_topic=$(openssl x509 -in mdm/push/push.pem -noout -subject -nameopt RFC2253 | grep -o 'com\.apple\.mgmt\.[A-Za-z0-9.-]*')
if [ -n "$old_topic" ] && [ "$old_topic" != "$new_topic" ]; then
  echo "STOP: this is a different certificate, not a renewal of the current one."
  echo "Using it would lose control of every device that already joined. Renew the old one at identity.apple.com/pushcert."
  exit 1
fi

if [ ! -f mdm/ca/ca.pem ]; then
  say "Creating the certificate authority for the devices"
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 7300 -subj "/CN=DeviceTrack MDM CA" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout mdm/ca/ca.key -out mdm/ca/ca.pem 2>/dev/null
fi

if [ -z "$(get IOS_BUNDLE_ID)" ]; then
  read -rp "Bundle ID of the DeviceTrack iPhone app (BUNDLE_ID in ios/project.yml): " bundle
  [[ "$bundle" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "That isn't a bundle ID."; exit 1; }
  put IOS_BUNDLE_ID "$bundle"
fi
[ -n "$(get MDM_API_KEY)" ] || put MDM_API_KEY "$(openssl rand -hex 32)"
[ -n "$(get MDM_WEBHOOK_KEY)" ] || put MDM_WEBHOOK_KEY "$(openssl rand -hex 32)"
put IOS_LOCK own-mdm
put MDM_URL http://nanomdm:9000
put COMPOSE_PROFILES mdm

say "Starting the MDM and giving it the certificate"
docker compose up -d nanomdm
for try in 1 2 3 4 5 6; do
  if out=$(cert upload /push/push.pem /push/push.key); then break; fi
  [ "$try" = 6 ] && { echo "Couldn't upload the certificate. See: docker compose logs nanomdm"; exit 1; }
  sleep 3
done
echo "$out"
put MDM_TOPIC "$(printf '%s\n' "$out" | tr -d '\r' | sed -n 's/^TOPIC=//p')"

docker compose up -d
docker compose restart caddy
say "Done. Back up .env, mdm/ and the nanomdm-data volume: without them, every device must join again."
echo "Next: README-MDM.md, step 4 (supervise one iPhone)."

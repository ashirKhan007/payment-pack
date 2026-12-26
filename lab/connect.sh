#!/usr/bin/env bash
# Opens the ways into the lab that the demo needs, then runs the given command.
# The browsers go through the two simulated phones. Needs root to enter the phones' network.
set -euo pipefail
cd "$(dirname "$0")/.."
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; sudo pkill -f lab/socks.ts || true' EXIT

forward() { kubectl port-forward "$1" "$2" >/dev/null & PIDS+=($!); }
address_of() { curl -sf localhost:8081/v1/network | jq -er ".subscribers[] | select(.msisdn == \"$1\") | .ip // empty"; }

forward service/carrier 8081:8081
for _ in $(seq 60); do ALI=$(address_of 920000000001) && SHOP=$(address_of 920000000002) && break; sleep 2; done
: "${ALI:?phone did not connect}" "${SHOP:?phone did not connect}"
echo "Ali's phone is $ALI, the shop's phone is $SHOP"

PHONES=$(pgrep -f nr-ue | tail -1)
in_phones() { sudo nsenter -t "$PHONES" -n "$@"; }
pgrep -af nr-ue; in_phones ip rule; in_phones ip route show table all | head -20; in_phones ip -br addr
in_phones curl -s -m 4 --interface "$ALI" -w '%{http_code}\n' "http://$(kubectl get service wallet -o jsonpath='{.spec.clusterIP}'):8080/healthz" || true
in_phones curl -s -m 4 --interface uesimtun0 -w '%{http_code}\n' "http://$(kubectl get service wallet -o jsonpath='{.spec.clusterIP}'):8080/healthz" || true
for pair in "1081 $ALI" "1082 $SHOP"; do
  # shellcheck disable=SC2086  # two arguments
  sudo nsenter -t "$PHONES" -n "$(command -v node)" lab/socks.ts $pair &
done
forward deployment/ueransim-gnb-ues 1081:1081
forward deployment/ueransim-gnb-ues 1082:1082
sleep 3

export ALI_PROXY=socks5://127.0.0.1:1081 SHOP_PROXY=socks5://127.0.0.1:1082 CARRIER_URL=http://localhost:8081
WALLET_URL="http://$(kubectl get service wallet -o jsonpath='{.spec.clusterIP}'):8080"
FILM_URL="http://$(kubectl get service film -o jsonpath='{.spec.clusterIP}')/"
SERVICE_TOKEN=$(kubectl get secret payment-pack -o jsonpath='{.data.token}' | base64 -d)
export WALLET_URL FILM_URL SERVICE_TOKEN
"$@"

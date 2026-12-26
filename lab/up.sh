#!/usr/bin/env bash
# Builds the lab in the current kind cluster. Usage: lab/up.sh [kind cluster name]
set -euo pipefail
cd "$(dirname "$0")/.."
CHARTS=oci://registry-1.docker.io/gradiantcharts

docker build -q -t payment-pack:lab .
kind load docker-image payment-pack:lab --name "${1:-kind}"
kubectl create secret generic payment-pack --from-literal=token="$(openssl rand -hex 24)" --dry-run=client -o yaml | kubectl create -f - || true
kubectl apply -f lab/services.yaml
kubectl wait deployment postgres carrier wallet film --for=condition=Available --timeout=5m
helm upgrade --install open5gs "$CHARTS/open5gs" --version 2.4.1 -f lab/values/open5gs.yaml
kubectl rollout status statefulset/open5gs-mongodb --timeout=5m
kubectl wait deployment --all --for=condition=Available --timeout=6m
# Phones that start before their SIM cards are in the database are refused, so they come last.
helm upgrade --install ueransim-gnb "$CHARTS/ueransim-gnb" --version 0.2.6 -f lab/values/ueransim.yaml
kubectl wait deployment --all --for=condition=Available --timeout=3m

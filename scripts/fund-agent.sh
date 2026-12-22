#!/usr/bin/env bash
# Funds the agent wallet from the Foundry `deployer` keystore on Base Sepolia (testnet only).
# Usage: scripts/fund-agent.sh <agent-address> [eth=0.005] [usdc=8]
set -euo pipefail

AGENT="${1:?agent address}"
ETH="${2:-0.005}"
USDC="${3:-8}"
RPC="${RPC_URL:-https://sepolia.base.org}"
TOKEN="0x036CbD53842c5426634e7929541eC2318f3dCF7e"
CAST="${CAST:-$(command -v cast || echo "$HOME/.foundry/bin/cast")}"

[[ "$("$CAST" chain-id --rpc-url "$RPC")" == "84532" ]] || { echo "RPC is not Base Sepolia" >&2; exit 1; }

PASSWORD_FILE="$(mktemp)"
trap 'rm -f "$PASSWORD_FILE"' EXIT
security find-generic-password -s "${DEPLOYER_KEYCHAIN_SERVICE:-web3-deployer-keystore}" -w >"$PASSWORD_FILE"

send() { "$CAST" send --rpc-url "$RPC" --account deployer --password-file "$PASSWORD_FILE" --json "$@" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r["transactionHash"], "status", int(r["status"],16))'; }

echo "ETH  $(send "$AGENT" --value "${ETH}ether")"
echo "USDC $(send "$TOKEN" "transfer(address,uint256)" "$AGENT" "$("$CAST" parse-units "$USDC" 6)")"

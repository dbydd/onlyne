#!/usr/bin/env bash
# Run one board daemon. Public MCP client endpoints are printed on stderr.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here/../.."
exec bun packages/mcp-server/src/main.ts serve "${1:-examples/cluster/gateways/mcp-server.json}"

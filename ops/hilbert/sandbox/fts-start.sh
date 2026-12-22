#!/bin/bash -p
set -euo pipefail
file=$HOME/.config/hilbert-v4/sb-mcp.token
[[ -f $file && ! -L $file && -O $file && $(/usr/bin/stat -c %a "$file") == 600 ]]
SB_MCP_TOKEN=$(<"$file")
[[ -n $SB_MCP_TOKEN ]]
export SB_MCP_TOKEN
exec "$@"

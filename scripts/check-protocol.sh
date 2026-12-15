#!/usr/bin/env bash
# Check the two consumers without updating either checkout or contacting GitHub.
set -eu
backend=$(cd "$(dirname "$0")/.." && pwd)
frontend=${1:-"$backend/../pixelbattle-frontend"}

check_pin() {
    local app=$1 pin actual
    pin=$(git -C "$app" rev-parse --verify :proto)
    if [ ! -e "$app/proto/.git" ]; then
        echo "Initialize proto in $app with git submodule update --init -- proto" >&2
        return 1
    fi
    actual=$(git -C "$app/proto" rev-parse HEAD)
    if [ "$pin" != "$actual" ] || [ -n "$(git -C "$app/proto" status --porcelain)" ]; then
        echo "$app/proto must be clean at $pin (currently $actual)" >&2
        return 1
    fi
    echo "$pin"
}

server=$(check_pin "$backend")
client=$(check_pin "$frontend")
if [ "$server" != "$client" ]; then
    echo "Protocol mismatch. Backend $server, frontend $client" >&2
    exit 1
fi
echo "Both applications use pixelbattle-protocol $server"

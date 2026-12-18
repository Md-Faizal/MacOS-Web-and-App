#!/bin/sh
set -e

# Start MacOS Node.js API server in background
node services/api/main/macos-api-server.js &
NODE_PID=$!

# Start Rust UCA Portal Gateway if binary exists
if [ -x /app/bin/portal-gateway ]; then
  /app/bin/portal-gateway &
  RUST_PID=$!
else
  echo "Warning: /app/bin/portal-gateway not found; running Node.js only"
  wait "$NODE_PID"
  exit $?
fi

cleanup() {
  kill -TERM "$NODE_PID" "$RUST_PID" 2>/dev/null || true
  wait "$NODE_PID" "$RUST_PID" 2>/dev/null || true
}
trap cleanup INT TERM

# Exit if either process terminates unexpectedly so Docker restart policy triggers
while kill -0 "$NODE_PID" 2>/dev/null && kill -0 "$RUST_PID" 2>/dev/null; do
  sleep 2
done

cleanup
exit 1

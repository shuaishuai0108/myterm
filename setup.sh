#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "=== myterm Setup ==="
echo ""

# Generate token if not set
if [ -z "$MYTERM_TOKEN" ]; then
    TOKEN_FILE="$SCRIPT_DIR/.myterm-token"
    if [ -f "$TOKEN_FILE" ]; then
        export MYTERM_TOKEN=$(cat "$TOKEN_FILE")
    else
        MYTERM_TOKEN="myterm-$(openssl rand -hex 12 2>/dev/null || head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
        echo "$MYTERM_TOKEN" > "$TOKEN_FILE"
        chmod 600 "$TOKEN_FILE"
    fi
fi

export MYTERM_TOKEN

# Install dependencies
echo ""
echo "Installing npm dependencies..."
npm install

# Setup systemd service
echo ""
echo "Installing systemd user service..."
SERVICE_FILE="$HOME/.config/systemd/user/myterm.service"
mkdir -p "$HOME/.config/systemd/user"

# Replace environment variables in service file
sed "s|/home/syy/myterm|$SCRIPT_DIR|g" "$SCRIPT_DIR/myterm.service" | \
sed "s|Environment=PORT=3000|Environment=MYTERM_TOKEN=${MYTERM_TOKEN}\nEnvironment=PORT=3000|" > "$SERVICE_FILE"

systemctl --user daemon-reload
systemctl --user enable myterm
systemctl --user start myterm

# Get hostname
HOSTNAME=$(hostname -f 2>/dev/null || hostname)
PORT="${PORT:-3000}"

echo ""
echo "=== myterm is ready! ==="
echo ""
echo "Access URL: http://${HOSTNAME}:${PORT}/"
echo "Token:      stored in .myterm-token (do not share)"
echo ""
echo "To get full URL with token:"
echo "  cat $TOKEN_FILE"
echo ""
echo "Commands:"
echo "  systemctl --user status myterm    # Check status"
echo "  systemctl --user restart myterm   # Restart"
echo "  systemctl --user stop myterm      # Stop"
echo ""
echo "Logs: journalctl --user -u myterm -f"

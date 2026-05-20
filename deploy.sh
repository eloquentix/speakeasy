#!/bin/bash
set -e

REMOTE_USER="radu"
REMOTE_HOST="104.236.69.158"
REMOTE_PATH="/var/www/speakeasy"
SERVICE_NAME="speakeasy"

echo "Deploying to $REMOTE_HOST:$REMOTE_PATH ..."

rsync -avz \
  --exclude '__pycache__' \
  --exclude '.git' \
  --exclude 'venv' \
  --exclude '.env' \
  --exclude '*.pyc' \
  ./ "$REMOTE_USER@$REMOTE_HOST:$REMOTE_PATH/"

echo "Restarting $SERVICE_NAME service..."
ssh "$REMOTE_USER@$REMOTE_HOST" "sudo systemctl restart $SERVICE_NAME"

echo "Done. https://speakeasy.eloquentix.com"

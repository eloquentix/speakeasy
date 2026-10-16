#!/bin/bash
set -e

REMOTE_USER="root"
REMOTE_HOST="104.236.69.158"
REMOTE_PATH="/var/www/speakeasy"
SERVICE_NAME="speakeasy"

echo "Deploying to $REMOTE_HOST:$REMOTE_PATH ..."

rsync -avz -e "ssh -i ~/.ssh/id_ed25519_eloquentix" \
  --exclude '__pycache__' \
  --exclude '.git' \
  --exclude 'venv' \
  --exclude '.env' \
  --exclude '*.pyc' \
  --exclude 'translations.log' \
  --exclude 'stats.json' \
  --exclude '*.tmp' \
  --exclude '.stfolder' \
  --exclude '.claude' \
  --exclude 'CLAUDE.md' \
  --exclude '.DS_Store' \
  ./ "$REMOTE_USER@$REMOTE_HOST:$REMOTE_PATH/"

echo "Restarting $SERVICE_NAME service..."
ssh -i ~/.ssh/id_ed25519_eloquentix "$REMOTE_USER@$REMOTE_HOST" "systemctl restart $SERVICE_NAME"

echo "Done. https://speakeasy.eloquentix.com"

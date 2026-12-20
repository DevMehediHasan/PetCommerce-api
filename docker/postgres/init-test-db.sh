#!/bin/sh
# Runs once, when the Postgres volume is first created: the e2e test database next to the dev
# one, owned by the same user (POSTGRES_USER from .env).
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -c "CREATE DATABASE petshop_test OWNER \"$POSTGRES_USER\";"

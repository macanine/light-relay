#!/bin/sh
set -eu
umask 077
(set -C; : > .env) 2>/dev/null || { printf '%s\n' '.env already exists' >&2; exit 1; }
{
  printf 'RELAY_PG_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  printf 'RELAY_SECRET=%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
  printf 'RELAY_ADMIN_ORIGIN=http://localhost:3000\n'
} > .env

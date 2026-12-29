#!/bin/sh
# Runs once, when the data volume is first created.
# Roles and databases live here, not in migrations, so passwords stay out of SQL files.
set -eu

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -v app_pw="$APP_DB_PASSWORD" <<'SQL'
create role openbrain_app login password :'app_pw';
create database openbrain;
create database openbrain_test;
SQL

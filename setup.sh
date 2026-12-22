#!/bin/sh
duckdb -unsigned -f sql/build_canada.sql
duckdb -unsigned -f sql/import_canada.sql
dgg-serve --data-root data --port 8080 &
python3 -m http.server 8000 --bind 127.0.0.1

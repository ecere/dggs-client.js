# OGC API - DGGS Demonstration Client in JavaScript

![ClientImage](images/dggsClient2.png)

![ClientImage](images/dggsClient.png)

## Overview

This demonstration client accesses [DGGS-UBJSON](https://docs.ogc.org/is/21-038r1/21-038r1.html#rc_data-ubjson) data packets from the [DGGAL High Vibes `dgg-serve`](https://github.com/ecere/dgg-vibes)
[OGC API - DGGS](https://docs.ogc.org/is/21-038r1/21-038r1.html) Server.
The density of buildings and places in Canada is computed with DuckDB from Overture Maps data and imported into a
DGGS-UBJSON Data Store with the [DGGAL DuckDB extension](https://github.com/ecere/dggal.duckdb). The JavaScript client renders the results as extruded hexagons,
together with vector tile layers from https://tiles.versatiles.org, using deck.gl and WebGL 2.

## Running the demonstration

- Build the [DGGAL High Vibes DGGS-UBJSON Store DuckDB extension](https://github.com/ecere/dggal.duckdb)

- Symlink the `build/` directory in this directory so that it can be loaded from `build/release/dggal_store.duckdb_extension`

- Install [DGGAL High Vibes](https://github.com/ecere/dgg-vibes) ([`pip install dgg-vibes`](https://pypi.org/project/dgg-vibes/))

- Run [`setup.sh`](setup.sh), or manually run:
   - `duckdb -unsigned -f sql/build_canada.sql` (use `build_canada.windows.sql` on Windows)
   - `duckdb -unsigned -f sql/import_canada.sql`  (use `import_canada.windows.sql` on Windows)
   - `dgg-serve --data-root data --port 8080 &`
   - `python3 -m http.server 8000 --bind 127.0.0.1`
- Open http://127.0.0.1:8000 in a Web browser

This demo relies on DGGAL High Vibes's `dgg-serve` to serve the results

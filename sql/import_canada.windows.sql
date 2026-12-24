.timer on
.shell if exist data\ca_buildings rmdir /s /q data\ca_buildings
LOAD 'build/release/dggal_store.duckdb_extension';

SELECT dggal_store_init(
   'ca', 'data', 'ca_buildings',
   'IVEA3H', 10, 17, 5,
   'Canada Building & Place Density',
   'Bounded per-root import from Overture Maps Canada buildings and places'
);

SELECT SUM(packages_written) AS packages_written,
       SUM(packets_written) AS packets_written,
       SUM(cells_written) AS cells_written
FROM dggal_store_import(
   'ca',
   'WITH bldgs AS (
       SELECT
          dggal_get_zone_from_wgs84_point(''IVEA3H'', 17, lat, lon) AS zone_id,
          count(*)::DOUBLE AS cnt
       FROM ''canada_buildings_clipped.parquet''
       WHERE lon BETWEEN $xmin AND $xmax
         AND lat BETWEEN $ymin AND $ymax
       GROUP BY zone_id
    ),
    places AS (
       SELECT
          dggal_get_zone_from_wgs84_point(''IVEA3H'', 17, lat, lon) AS zone_id,
          count(*)::DOUBLE AS cnt
       FROM ''canada_places.parquet''
       WHERE lon BETWEEN $xmin AND $xmax
         AND lat BETWEEN $ymin AND $ymax
       GROUP BY zone_id
    )
    SELECT
       coalesce(b.zone_id, p.zone_id) AS zone_id,
       b.cnt / (dggal_get_zone_area(''IVEA3H'', coalesce(b.zone_id, p.zone_id)) / 1e6) AS bldgs_per_km2,
       p.cnt / (dggal_get_zone_area(''IVEA3H'', coalesce(b.zone_id, p.zone_id)) / 1e6) AS places_per_km2
    FROM bldgs b
    FULL OUTER JOIN places p ON b.zone_id = p.zone_id',
   bbox := [41.5, -141.5, 83.5, -52.0]
);

SELECT dggal_store_rebuild_overviews('ca');

SELECT COUNT(*) AS ca_roots FROM dggal_store_list_roots('ca', level := 17, existing := true);

-- Native DuckDB memory usage (replaces Linux /proc/self/status)
SELECT ROUND(SUM(memory_usage_bytes) / (1024.0 * 1024.0), 1) AS duckdb_mem_mb
FROM duckdb_memory();

.timer on
INSTALL httpfs; LOAD httpfs;
INSTALL spatial; LOAD spatial;
SET s3_region='us-west-2';

SET VARIABLE release = (
    SELECT regexp_extract(file, 'release/([^/]+)/', 1)
    FROM glob('s3://overturemaps-us-west-2/release/*/theme=places/type=place/*.parquet')
    ORDER BY file DESC
    LIMIT 1
);
SELECT 'Using Overture release: ' || getvariable('release') AS status;

SET VARIABLE min_lon = -141.1;
SET VARIABLE min_lat = 41.6;
SET VARIABLE max_lon = -52.5;
SET VARIABLE max_lat = 83.2;

-- 1. Cache Overture Places in Canada
.shell powershell -NoProfile -Command "if (-not (Test-Path 'canada_places.parquet')) { 'SELECT ''Caching all Overture Places in Canada...'' AS status; COPY (SELECT (bbox.ymin + bbox.ymax) * 0.5 AS lat, (bbox.xmin + bbox.xmax) * 0.5 AS lon, basic_category FROM read_parquet(''s3://overturemaps-us-west-2/release/'' || getvariable(''release'') || ''/theme=places/type=place/*'') WHERE bbox.xmin BETWEEN getvariable(''min_lon'') AND getvariable(''max_lon'') AND bbox.ymin BETWEEN getvariable(''min_lat'') AND getvariable(''max_lat'') AND addresses[1].country = ''CA'') TO ''canada_places.parquet'' (FORMAT PARQUET);' | Set-Content .tmp_step.sql } else { 'SELECT ''Using cached canada_places.parquet'' AS status;' | Set-Content .tmp_step.sql }"
.read .tmp_step.sql

-- 2. Cache Overture Buildings in Canada (bbox centroids)
.shell powershell -NoProfile -Command "if (-not (Test-Path 'canada_buildings.parquet')) { 'SELECT ''Caching all Overture Buildings in Canada...'' AS status; COPY (SELECT (bbox.ymin + bbox.ymax) * 0.5 AS lat, (bbox.xmin + bbox.xmax) * 0.5 AS lon FROM read_parquet(''s3://overturemaps-us-west-2/release/'' || getvariable(''release'') || ''/theme=buildings/type=building/*'') WHERE bbox.xmin BETWEEN getvariable(''min_lon'') AND getvariable(''max_lon'') AND bbox.ymin BETWEEN getvariable(''min_lat'') AND getvariable(''max_lat'')) TO ''canada_buildings.parquet'' (FORMAT PARQUET);' | Set-Content .tmp_step.sql } else { 'SELECT ''Using cached canada_buildings.parquet'' AS status;' | Set-Content .tmp_step.sql }"
.read .tmp_step.sql

-- 3. Fetch, subdivide, and cache Canada's national maritime boundary
.shell powershell -NoProfile -Command "if (-not (Test-Path 'canada_boundary.parquet')) { 'SELECT ''Downloading and caching Canada boundary...'' AS status; COPY (SELECT UNNEST(ST_Dump(ST_Subdivide(geometry, 128))).geom AS geom FROM read_parquet(''s3://overturemaps-us-west-2/release/'' || getvariable(''release'') || ''/theme=divisions/type=division_area/*'') WHERE subtype = ''country'' AND country = ''CA'' AND class = ''maritime'') TO ''canada_boundary.parquet'' (FORMAT PARQUET);' | Set-Content .tmp_step.sql } else { 'SELECT ''Using cached canada_boundary.parquet'' AS status;' | Set-Content .tmp_step.sql }"
.read .tmp_step.sql

-- 4. Clip buildings against subdivided boundary tiles
SELECT 'Clipping canada_buildings.parquet -> canada_buildings_clipped.parquet...' AS status;
COPY (
    SELECT b.*
    FROM 'canada_buildings.parquet' b
    JOIN (
        SELECT UNNEST(ST_Dump(ST_Subdivide(geom, 128))).geom AS geom
        FROM 'canada_boundary.parquet'
    ) c
      ON ST_Within(ST_Point(b.lon, b.lat), c.geom)
) TO 'canada_buildings_clipped.parquet' (FORMAT PARQUET);

-- 5. Print summary counts and clean up temp file
SELECT
    before_cnt,
    after_cnt,
    before_cnt - after_cnt AS us_buildings_removed
FROM (
    SELECT
        (SELECT count(*) FROM 'canada_buildings.parquet') AS before_cnt,
        (SELECT count(*) FROM 'canada_buildings_clipped.parquet') AS after_cnt
);

.shell if exist .tmp_step.sql del /f /q .tmp_step.sql

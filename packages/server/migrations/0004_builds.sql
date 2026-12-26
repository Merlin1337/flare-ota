-- App builds registered with `flare-ota builds add`: the bundle inside the binary, so the first
-- update after an install can be a patch too. The bundle itself is stored like any other asset.
CREATE TABLE builds (
  id TEXT PRIMARY KEY,            -- the embedded update id devices send while they run the built-in code
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  runtime_version TEXT NOT NULL,
  launch_hash TEXT NOT NULL,
  app_version TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX builds_selection ON builds(platform, runtime_version, created_at DESC);

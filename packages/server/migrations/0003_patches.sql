-- Binary patches (bsdiff) from one launch bundle to another, in R2 under patches/<base>/<target>.
-- Keyed by content, so a promoted or republished bundle keeps its patches.
CREATE TABLE patches (
  base_hash TEXT NOT NULL,
  target_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  served INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (base_hash, target_hash)
);
CREATE INDEX patches_target ON patches(target_hash);

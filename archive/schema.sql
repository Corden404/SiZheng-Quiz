-- Only the private archive Worker can access this D1 database.
CREATE TABLE IF NOT EXISTS archive_blocks (
  generation TEXT NOT NULL,
  part INTEGER NOT NULL CHECK(part BETWEEN 0 AND 511),
  payload TEXT NOT NULL,
  PRIMARY KEY(generation,part)
) WITHOUT ROWID;

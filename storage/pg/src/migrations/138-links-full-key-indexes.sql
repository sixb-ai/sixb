-- A link is looked up by its whole key from expressions, such as a replacement plan's identity
-- keys, so the planner sees no values and rates each index on `links` at one row. It took the
-- smallest: `idx_links_target`, which keys only the target. Where one target holds a large share of
-- a project's links, each lookup read and filtered every link to it: 60-70 ms apiece, and minutes
-- per page of a link plan.
--
-- The target index now carries the whole key, so whichever index serves a full key reads one row.
-- `idx_links_source` is a prefix of the primary key, which serves source lookups as well; kept, it
-- would be the smallest again and filter by target the same way.
--
-- IF [NOT] EXISTS: the index may already have been built by hand, concurrently, on a live database.
CREATE INDEX IF NOT EXISTS idx_links_target_key
  ON links (project_id, target_type_id, target_id, link_id, source_type_id, source_id);

DROP INDEX IF EXISTS idx_links_target;
DROP INDEX IF EXISTS idx_links_source;

-- Look up a G1 submitter's URLs without reading every cache on refusal.
-- G2 never sets source_group, so it pays no per-row index writes.
CREATE INDEX caches_source_group ON caches (source_group) WHERE source_group IS NOT NULL;

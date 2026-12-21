-- G1 admission limits apply across hostnames (ADR-0028). Keep only the
-- submitting network prefix (IPv4 /24 or IPv6 /64), never the complete
-- address. G2 and pre-existing rows leave it NULL. No additional index.
ALTER TABLE caches ADD COLUMN source_group TEXT;

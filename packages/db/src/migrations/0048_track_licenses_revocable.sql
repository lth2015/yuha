-- A song licence closes on a full refund too (product owner, 2026-11-30:
-- "全额退款生效后，关闭对应授权和后续下载入口，保留订单记录"). The row stays:
-- `track_licenses` is the authorship and rights record, so a refund marks it
-- revoked rather than deleting it.
--
-- One ACTIVE licence per buyer per song, as for official BGM (0047): `active`
-- is 1 while the licence stands and NULL once revoked, so a refunded buyer can
-- license the song again. The new key is added before the old one is dropped,
-- because the foreign key on track_id needs an index that starts with it.
ALTER TABLE track_licenses
  ADD COLUMN revoked_at DATETIME(3) NULL,
  ADD COLUMN revoke_reason VARCHAR(64) NULL,
  ADD COLUMN active TINYINT GENERATED ALWAYS AS (IF(revoked_at IS NULL, 1, NULL)) STORED,
  ADD UNIQUE KEY track_licenses_active_uk (track_id, buyer_id, active)
-- ;;

ALTER TABLE track_licenses DROP INDEX track_licenses_track_buyer_uk

-- The AI scene MV's closing card (docs/VIDEO_BRAND_FRAME.md; product owner,
-- 2026-11-29): 1.5 seconds of the YUHA mark after the chosen span, on by
-- default; the paid AI video lets its owner turn it off. The small watermark
-- is not optional and has no column.
ALTER TABLE scene_mvs
  ADD COLUMN end_card TINYINT(1) NOT NULL DEFAULT 1 AFTER description;

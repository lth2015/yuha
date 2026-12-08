-- The writing-rule check on lyrics a model wrote for this job
-- (docs/LYRIC_MORA_SPEC.md §6): which rules it broke, and for Japanese each
-- sung line's morae and which reader counted them. Kept with the job so the
-- quality card reads a record instead of re-reading Japanese on every visit.
-- NULL for a job whose lyrics the creator wrote, an instrumental, or a job
-- from before this column. Measured only: nothing reads it to refuse a song.
ALTER TABLE generation_jobs
  ADD COLUMN lyric_check JSON NULL

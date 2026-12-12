-- What each shared overlay video's stored file holds (#1158, part 1/6 of #1157): the lowercase hex
-- SHA-256 and the byte size of the final WebM on disk (after transcoding), so overlays can later
-- check their cached copy against it. NULL means "unknown", never "empty": rows from before this
-- migration keep NULL until the back-fill (#1160) records them. Both columns are added in one
-- statement so a failure can't leave only one of them behind.
ALTER TABLE shared_overlay_video
  ADD COLUMN content_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER filename,
  ADD COLUMN size_bytes INT UNSIGNED NULL AFTER content_sha256;

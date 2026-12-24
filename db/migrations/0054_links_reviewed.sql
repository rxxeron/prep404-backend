-- 0054: the project owner approved every study link behind "start here" on 24 Dec 2026. No link changes; a link added later
-- starts as not reviewed again.
UPDATE progress.chapter_links SET reviewed = true WHERE NOT reviewed;
UPDATE progress.topic_links SET reviewed = true WHERE NOT reviewed;

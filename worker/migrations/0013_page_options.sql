-- Plan 3 Task 5: per-page view options (parity §2.5: "Sayfa başına Varsayılan, Serif, Mono",
-- "Küçük metin", "Tam genişlik"; no workspace default). Everyone who opens the page sees them;
-- changing one needs `edit` and writes no `changes` row (they are not in the tree). The
-- 0012 number is taken by content_edited_at, so this is 0013 (the plan's file list said 0012).
ALTER TABLE pages ADD COLUMN font TEXT NOT NULL DEFAULT 'default' CHECK (font IN ('default','serif','mono'));
ALTER TABLE pages ADD COLUMN small_text INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN full_width INTEGER NOT NULL DEFAULT 0;

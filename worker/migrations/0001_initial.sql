-- NovaFlix Worker persistence schema.
-- History stores the latest progress row per provider/title, matching the
-- Rust HistoryManager. Favourites are toggled atomically through the enabled
-- flag and a unique collection/item key.

CREATE TABLE IF NOT EXISTS library_items (
  collection TEXT NOT NULL CHECK (collection IN ('history', 'favorites')),
  item_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  sort_time INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (collection, item_key)
);

CREATE INDEX IF NOT EXISTS idx_library_collection_sort
  ON library_items (collection, enabled, sort_time DESC);

CREATE INDEX IF NOT EXISTS idx_library_subject
  ON library_items (collection, provider, subject_id);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
);

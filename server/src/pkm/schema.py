# pattern: Functional Core
"""SQLite DDL for the PKM database. Executescript-able; owns all tables,
FTS5 indexes, and the triggers that keep FTS in sync with base tables.

Every statement is IF NOT EXISTS so this whole script is safe to run
against both a brand-new (empty) file and an already-populated database:
it is the single source of truth for the base schema, run by the importer
when it builds a fresh sqlite file from a Roam export, and by
server/db.py's init_db() at process startup so an empty data dir (no
import ever run) still gets working tables. Additive tables use
replayable IF-NOT-EXISTS statements here. Columns also need a guarded
migration in server/db.py because SQLite has no ADD COLUMN IF NOT EXISTS;
client replicas use the generated schema hash to rebootstrap on change.

BASE_DDL contains the client-facing schema (replicated to all clients).
SERVER_DDL contains what must not be installed on clients: server-only
tables and triggers (change journal, batch idempotency, rename/merge rewrite
records, block authors) and the todo index."""
from pkm.todo import marker_sql

BASE_DDL = """
CREATE TABLE IF NOT EXISTS pages(
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL UNIQUE,
  created_at  INTEGER,
  updated_at  INTEGER
);

-- ON DELETE CASCADE requires PRAGMA foreign_keys=ON per connection (SQLite default is OFF)
CREATE TABLE IF NOT EXISTS blocks(
  uid         TEXT PRIMARY KEY,
  page_id     INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  parent_uid  TEXT REFERENCES blocks(uid) ON DELETE CASCADE,
  order_idx   INTEGER NOT NULL,
  text        TEXT NOT NULL,
  heading     INTEGER,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER,
  updated_at  INTEGER,
  view_type   TEXT CHECK(view_type IN ('numbered','document'))
);
CREATE INDEX IF NOT EXISTS idx_blocks_page ON blocks(page_id);
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_uid);

CREATE TABLE IF NOT EXISTS refs(
  src_block_uid  TEXT NOT NULL REFERENCES blocks(uid) ON DELETE CASCADE,
  target_page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK(kind IN ('link','tag','attribute')),
  PRIMARY KEY (src_block_uid, target_page_id, kind)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_refs_target ON refs(target_page_id);

-- Incoming ((uid)) index, the block-level analogue of refs.
-- No FK on target_block_uid: an unresolved ((uid)) is a legal state (it
-- renders unresolved), so dangling rows are permitted and simply never
-- match a count query. Rows are derived from block text at every write
-- choke point (ops_apply.py, localOps.ts, apply.ts) and NEVER shipped
-- over sync -- targets are uids, needing no id resolution, and the
-- extractor is parity-pinned (refs_parity.json).
CREATE TABLE IF NOT EXISTS block_refs(
  src_block_uid    TEXT NOT NULL REFERENCES blocks(uid) ON DELETE CASCADE,
  target_block_uid TEXT NOT NULL,
  PRIMARY KEY (src_block_uid, target_block_uid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_block_refs_target ON block_refs(target_block_uid);

CREATE TABLE IF NOT EXISTS assets(
  sha256      TEXT PRIMARY KEY,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER,
  -- LLM-generated searchable description; all nullable.
  -- status is derived: described (description set) / failed
  -- (describe_error set) / pending (neither).
  description    TEXT,
  described_at   INTEGER,
  describe_error TEXT
);

-- keyed by blocks' implicit rowid: never VACUUM without rebuilding FTS ('rebuild' command)
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(text, content='blocks');
CREATE TRIGGER IF NOT EXISTS blocks_fts_ai AFTER INSERT ON blocks BEGIN
  INSERT INTO blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS blocks_fts_ad AFTER DELETE ON blocks BEGIN
  INSERT INTO blocks_fts(blocks_fts, rowid, text)
  VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS blocks_fts_au AFTER UPDATE OF text ON blocks BEGIN
  INSERT INTO blocks_fts(blocks_fts, rowid, text)
  VALUES ('delete', old.rowid, old.text);
  INSERT INTO blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, content='pages', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts(rowid, title) VALUES (new.id, new.title);
END;
CREATE TRIGGER IF NOT EXISTS pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts(pages_fts, rowid, title)
  VALUES ('delete', old.id, old.title);
END;
CREATE TRIGGER IF NOT EXISTS pages_fts_au AFTER UPDATE OF title ON pages BEGIN
  INSERT INTO pages_fts(pages_fts, rowid, title)
  VALUES ('delete', old.id, old.title);
  INSERT INTO pages_fts(rowid, title) VALUES (new.id, new.title);
END;
"""

# Added after the tables above shipped; kept as its own statement (rather
# than folded into BASE_DDL's initial CREATE block) as a record of schema
# history, but it is just as idempotent and is executed as part of BASE_DDL
# below -- init_db() runs the whole of DDL (BASE_DDL + SERVER_DDL), not this
# alone, so both a fresh data dir and an already-populated
# database converge on the same schema.
SIDEBAR_ENTRIES_DDL = """
CREATE TABLE IF NOT EXISTS sidebar_entries(
  id         INTEGER PRIMARY KEY,
  title      TEXT NOT NULL UNIQUE,
  order_idx  INTEGER NOT NULL
);
"""

BASE_DDL += SIDEBAR_ENTRIES_DDL

# Server-only DDL: the change journal (offline sync) and batch idempotency
# records. Deliberately NOT part of BASE_DDL: the client replica is built from
# BASE_DDL alone -- installing these triggers there would grow an unused local
# journal on every upsert.
#
# Journal rows come from row-level triggers, not per-route code: a single
# op touches many rows beyond its target (sibling shifts, subtree moves,
# cascade deletes, implicit page creation), and triggers capture every
# affected row on every write path, current and future. Cascade deletes
# fire these triggers only when PRAGMA recursive_triggers=ON (db.py).
#
# A block's delete row also records the page the block was on (page_id),
# and so does the tombstone a diverted create writes for the block the
# server never created (ops_core.JournalBlock); every other row leaves it
# NULL. A skipped top-level move with no page_title
# shifted the top level of the block's own page on the client, and once
# the block is gone this is the server's only record of that page
# (ops_apply._orphan_move_siblings). A database that predates the column
# gets it and the re-created trigger from db._ensure_schema_migrations.
# The lookup scans the journal newest first, with no index: an index would
# cost every journal insert, and the lookup runs only on that rare skip.
BLOCKS_CHG_AD_TRIGGER = """
CREATE TRIGGER IF NOT EXISTS blocks_chg_ad AFTER DELETE ON blocks BEGIN
  INSERT INTO changes(kind, entity_id, deleted, page_id)
  VALUES ('block', old.uid, 1, old.page_id);
END;
"""

# The few blocks that may hold a todo marker, for /api/todos, which would
# otherwise look at every block's text. Server-only, since a change to
# BASE_DDL has every device download its replica again.
TODO_INDEX_DDL = f"""
CREATE INDEX IF NOT EXISTS idx_blocks_todo ON blocks(uid)
  WHERE {marker_sql("text")};
"""

SERVER_DDL = TODO_INDEX_DDL + """
CREATE TABLE IF NOT EXISTS changes(
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK(kind IN ('block','page','sidebar')),
  entity_id  TEXT NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  page_id    INTEGER
);

CREATE TRIGGER IF NOT EXISTS blocks_chg_ai AFTER INSERT ON blocks BEGIN
  INSERT INTO changes(kind, entity_id, deleted) VALUES ('block', new.uid, 0);
END;
CREATE TRIGGER IF NOT EXISTS blocks_chg_au AFTER UPDATE ON blocks BEGIN
  INSERT INTO changes(kind, entity_id, deleted) VALUES ('block', new.uid, 0);
END;
""" + BLOCKS_CHG_AD_TRIGGER + """

CREATE TRIGGER IF NOT EXISTS pages_chg_ai AFTER INSERT ON pages BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('page', CAST(new.id AS TEXT), 0);
END;
CREATE TRIGGER IF NOT EXISTS pages_chg_au AFTER UPDATE ON pages BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('page', CAST(new.id AS TEXT), 0);
END;
CREATE TRIGGER IF NOT EXISTS pages_chg_ad AFTER DELETE ON pages BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('page', CAST(old.id AS TEXT), 1);
END;

CREATE TRIGGER IF NOT EXISTS sidebar_chg_ai AFTER INSERT ON sidebar_entries BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('sidebar', CAST(new.id AS TEXT), 0);
END;
CREATE TRIGGER IF NOT EXISTS sidebar_chg_au AFTER UPDATE ON sidebar_entries BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('sidebar', CAST(new.id AS TEXT), 0);
END;
CREATE TRIGGER IF NOT EXISTS sidebar_chg_ad AFTER DELETE ON sidebar_entries BEGIN
  INSERT INTO changes(kind, entity_id, deleted)
  VALUES ('sidebar', CAST(old.id AS TEXT), 1);
END;

CREATE TABLE IF NOT EXISTS applied_batches(
  batch_id     TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL,
  applied_at   INTEGER NOT NULL
);

-- Each time the server changed one block's text: a rename, merge, page delete
-- or the title migration, or an op whose text was brought up to date. The
-- sha256 of that text before and after, plus what moved.
-- `kind` says what old_title/new_title mean:
--   retitle  old_title -> new_title (rename, merge, title migration); both
--            '' for an op, whose rows name no title
--   unlink   old_title = the deleted page's title, new_title = ''
--   inline   old_title = the target block uid, new_title = the copied text
-- The allowed values are enforced by SQLite's CHECK and the RewriteKind type.
-- A stale device's update_text walks from the text it was made on to the
-- text the block holds (replay_core.RewriteHistory): that says how old the
-- edit is, and gives the copies for its refs to deleted blocks. Where its
-- links went, page_renames and page_deletions say; only an older server
-- reads the titles here. The rows of one before/after pair are one step, and
-- a repeat replaces it (rewrite_log.write_steps). An op's names no title, so
-- once a stale edit is sent again an older server no longer finds them.
-- Push-time resolution only: no journal trigger, never replicated, and
-- pruned to the last 30 days on every rewrite. No FK on uid -- a row
-- outliving its block is inert, and the block may be deleted and its edit
-- still arrive.
-- base_seq and after_seq are the journal positions the titles in the text
-- before and after are as of: for a route's rows, the journal head before
-- its first write, and its event's seq (page_renames, page_deletions). A
-- route with no event, a daily note's delete or the title migration, gives
-- the head after its last write. For an op's, how old the text sent was, and
-- how far it was brought (replay_core.op_step).
-- copy_seq is what an inline row's copied text is as of, NULL on the others,
-- and sent_by the client whose op wrote the row, NULL on a route's.
-- own_base_seq is on those of an op that replaced a route's step and kept its
-- base_seq (replay_core.in_place_of), since a draft on that text can be that
-- old on any device: it is how old the op's own text was. Else NULL. A row
-- with no base_seq is from before the five existed, and is not read.
CREATE TABLE IF NOT EXISTS block_rewrites(
  uid        TEXT NOT NULL,
  base_hash  TEXT NOT NULL,
  after_hash TEXT NOT NULL,
  old_title  TEXT NOT NULL,
  new_title  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'retitle'
             CHECK(kind IN ('retitle','unlink','inline')),
  base_seq   INTEGER,
  after_seq  INTEGER,
  copy_seq   INTEGER,
  sent_by    TEXT,
  own_base_seq INTEGER
);
CREATE INDEX IF NOT EXISTS idx_block_rewrites_uid
  ON block_rewrites(uid, base_hash);

-- Today's daily-note conflict header for each block that has had a text
-- conflict today, so later conflicts on the same block append
-- under it rather than minting another header. day is the daily page's
-- title. Server-only like block_rewrites: conflicts are resolved at push
-- time, clients only ever see the header and child blocks. Every recorded
-- header prunes the rows for other days, so the table holds today's alone;
-- a row whose header the user deleted is inert (the lookup checks the block
-- is still on that day's page).
CREATE TABLE IF NOT EXISTS conflict_headers(
  target_uid TEXT NOT NULL,
  day        TEXT NOT NULL,
  header_uid TEXT NOT NULL,
  PRIMARY KEY (target_uid, day)
);

-- The title of each page a user deleted and the journal seq the delete left
-- behind. A stale device's batch (seen_seq below that seq) must not
-- re-create the page from edits made before it saw the delete, so the push
-- consults this table (rewrite_log.load_events). Daily-note titles and the
-- journal cleanup record nothing, and a merge is in page_renames.
-- Push-time resolution only, like block_rewrites: no journal trigger, never
-- replicated, and pruned to the last 30 days on every recorded delete. No
-- uniqueness: a page deleted, re-created and deleted again leaves two rows,
-- and an edit goes by the first after the position its text is as of.
CREATE TABLE IF NOT EXISTS page_deletions(
  title      TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_page_deletions_seq
  ON page_deletions(seq);

-- Each rename and merge: the page's stored titles, and the journal head once
-- its row was retitled or, for a merge, removed. merged is 1 when a page had
-- new_title already and its row was kept. With page_deletions these are the
-- events a stale edit is read against; no two share a seq, since each writes
-- to the journal. The title migration records nothing. Push-time resolution
-- only, like block_rewrites: no journal trigger, never replicated, and pruned
-- to the last 30 days on every recorded rename.
CREATE TABLE IF NOT EXISTS page_renames(
  old_title  TEXT NOT NULL,
  new_title  TEXT NOT NULL,
  merged     INTEGER NOT NULL CHECK(merged IN (0,1)),
  seq        INTEGER NOT NULL,
  renamed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_page_renames_seq
  ON page_renames(seq);
CREATE INDEX IF NOT EXISTS idx_page_renames_renamed_at
  ON page_renames(renamed_at);

-- Whose words each block holds: the client that made it, and the one that
-- last put it back, each NULL once another has written in it. An undo's or
-- redo's delete asks it whether to keep a copy
-- (server/block_authors.py has the rules). Push-time resolution only, like
-- block_rewrites: no journal trigger, never replicated. No FK on uid and no
-- pruning: the row outlives its block, and without the row an undo that puts
-- the block back would look like making it.
CREATE TABLE IF NOT EXISTS block_authors(
  uid       TEXT PRIMARY KEY,
  made_by   TEXT,
  placed_by TEXT
) WITHOUT ROWID;
-- Only a block from before this table has no row when it goes.
CREATE TRIGGER IF NOT EXISTS blocks_authors_ad AFTER DELETE ON blocks BEGIN
  INSERT OR IGNORE INTO block_authors(uid) VALUES (old.uid);
END;

-- Generation token: a rebuilt database (importer swap) repopulates
-- the journal, so a stale client cursor usually sits BELOW latest_seq and the
-- since>latest reset check never fires -- a replica would silently pull from
-- mid-journal and permanently miss rows. Each database mints a random token
-- once; the sync endpoints echo it and a client re-bootstraps when it
-- changes. OR IGNORE keeps idempotent DDL replays from rotating the token.
CREATE TABLE IF NOT EXISTS sync_meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO sync_meta(key, value)
  SELECT 'db_generation', lower(hex(randomblob(16)));
INSERT OR IGNORE INTO sync_meta(key, value)
VALUES ('plain_space_title_canonicalization', '0');
"""

DDL = BASE_DDL + SERVER_DDL

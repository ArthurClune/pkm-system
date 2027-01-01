# pattern: Imperative Shell
"""Materialise the perf fixture into a SQLite DB through the real write path.

Ops go through ops_apply.apply_batch -- the same function POST /api/ops
uses -- so the derived tables come out exactly as in prod: triggers fill
blocks_fts and changes, and the product's Python (store.reindex_refs_for_text)
fills refs and block_refs. Two keys, on purpose: `cache_key` (generator +
DDL + product source) decides when the cached DB is rebuilt, so a change to
the write path rebuilds it; `fixture_hash` (generator only) decides whether
two runs are comparable, so a schema or product change is measured against
the baseline rather than excused from it.

The cache dir is shared by every worktree and session on the machine, so
its writes happen under `cache_lock`, and entries unused for about a week
are pruned."""
from __future__ import annotations

import fcntl
import hashlib
import os
import sys
import tempfile
import time
from collections.abc import Callable, Generator, Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from pydantic import TypeAdapter

import pkm
from pkm.contracts.ops import BatchId, BlockOp, ClientId, OpBatch, PageId
from pkm.database import Db
from pkm.refs import CanonicalTitle
from pkm.schema import DDL
from pkm.server.db import init_db, open_db
from pkm.server import ops_core
from pkm.server.ops_apply import apply_batch
from pkm.server.store import fetch_page
from pkm.server.sync_meta import title_reader

if TYPE_CHECKING:
    from pkm.server.ops_core import JudgedBatch

from perfcheck import fixture as _fixture_mod
from perfcheck.fixture import (RENAME_APPLIED_AT_MS, RENAME_SOURCE_TITLE,
                               RENAME_TARGET_TITLE, generate)
from perfcheck.run_core import stale_entries

_FIXTURE_SRC = Path(_fixture_mod.__file__).read_bytes()
_BUILD_SRC = Path(__file__).read_bytes()
# the product in whichever venv runs this: a merge-base run hashes the base's
_PRODUCT_ROOT = Path(pkm.__file__).parent
_BLOCK_OP: TypeAdapter[BlockOp] = TypeAdapter(BlockOp)

LOCK_WAIT_S = 20 * 60  # a frontend confirmation takes minutes, not this long
UNUSED_FOR_S = 7 * 86_400  # a run marks what it uses; no run lasts this long
ORPHAN_AFTER_S = 3600  # builds take seconds under the lock; older temps are dead

# The schema seeds db_generation randomly and the sync snapshot carries it,
# so its gzip size would move by a byte or two per rebuild and read as an
# api_bytes regression. Pinned here, never in the product schema.
FIXTURE_DB_GENERATION = "0" * 32


class CacheLockTimeout(RuntimeError):
    pass


@contextmanager
def cache_lock(name: str, holder: str) -> Generator[None, None, None]:
    """Exclusive flock on `cache_dir()/<name>.lock`, machine-wide. Waits,
    saying so, while another perf check holds it; the OS drops the lock if
    the holder dies."""
    path = cache_dir() / f"{name}.lock"
    with path.open("a") as fh:
        deadline = time.monotonic() + LOCK_WAIT_S
        waiting = False
        while True:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise CacheLockTimeout(
                        f"another perf check still holds {holder} ({path}) "
                        f"after {LOCK_WAIT_S} s") from None
                if not waiting:
                    print(f"perf: another perf check holds {holder}; waiting for {path}",
                          file=sys.stderr, flush=True)
                    waiting = True
                time.sleep(1)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _judged(batch: OpBatch) -> JudgedBatch:
    """`batch` as this tree's `apply_batch` takes it. The merge-base run
    imports this harness with the base's `pkm`, and a base from before the
    judges left `apply_batch` has no `judge_batch`: its `apply_batch`
    takes the batch itself and judges it there."""
    judge = getattr(ops_core, "judge_batch", lambda unjudged: unjudged)
    return judge(batch)


def _rename_page(db: Db, page_id: PageId, old_title: CanonicalTitle,
                 new_title: CanonicalTitle, now_ms: int,
                 canonical: Callable[[str], str]) -> None:
    """`rename_page_rows`, wherever this `pkm` keeps it. The merge-base run
    imports this harness with the base's `pkm`, and a base from before
    `page_changes` has the function in `store`."""
    try:
        from pkm.server.page_changes import rename_page_rows
    except ModuleNotFoundError as missing:
        if missing.name != "pkm.server.page_changes":
            raise
        from pkm.server import store
        rename_page_rows = getattr(store, "rename_page_rows")
    rename_page_rows(db, page_id, old_title, new_title, now_ms, canonical)


def fixture_hash() -> str:
    return hashlib.sha256(_FIXTURE_SRC).hexdigest()[:16]


def _source_digest(root: Path) -> bytes:
    h = hashlib.sha256()
    for p in sorted(root.rglob("*.py")):
        for part in (p.relative_to(root).as_posix().encode(), p.read_bytes()):
            h.update(len(part).to_bytes(8, "big"))
            h.update(part)
    return h.digest()


def cache_key(seed: int, scale: float) -> str:
    h = hashlib.sha256()
    for part in (_FIXTURE_SRC, _BUILD_SRC, DDL.encode(), _source_digest(_PRODUCT_ROOT),
                 f"{seed}:{scale}".encode()):
        h.update(len(part).to_bytes(8, "big"))  # delimits the parts
        h.update(part)
    return h.hexdigest()[:16]


def cache_dir() -> Path:
    d = Path(os.environ.get("PKM_PERF_CACHE", Path.home() / ".cache" / "pkm-perf"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def build(dest: Path, seed: int = 1, scale: float = 1.0) -> None:
    fx = generate(seed, scale)
    init_db(dest)
    con = open_db(dest)
    try:
        con.execute("UPDATE sync_meta SET value = ? WHERE key = 'db_generation'",
                    (FIXTURE_DB_GENERATION,))
        con.commit()
        for i, batch in enumerate(fx.batches):
            # The generator's ops are plain dicts: each is validated as one.
            ob = OpBatch(client_id=ClientId("perf-fixture"),
                         batch_id=BatchId(f"fixture-{i:06d}"),
                         ops=[_BLOCK_OP.validate_python(op)
                              for op in batch.ops])
            apply_batch(con, _judged(ob), batch.now_ms)
            con.commit()
        # Seeded once, directly through the store function a real rename
        # uses (rename is a route, not an op batch): leaves a block_rewrites
        # row for ops/edit-rename-replay (perfcheck.backend) to walk, and
        # a page_renames row to follow.
        canonical = title_reader(con)
        rename_source_title = canonical(RENAME_SOURCE_TITLE)
        rename_target_title = canonical(RENAME_TARGET_TITLE)
        source = fetch_page(con, rename_source_title)
        if source is None:
            raise RuntimeError(
                f"perf fixture: {RENAME_SOURCE_TITLE!r} missing before its seeded rename")
        _rename_page(con, source["page_id"], rename_source_title,
                     rename_target_title, RENAME_APPLIED_AT_MS,
                     title_reader(con))
        con.commit()
        con.executemany(
            "INSERT INTO assets(sha256, filename, mime, size, created_at, description)"
            " VALUES (?,?,?,?,?,?)",
            [(a.sha256, a.filename, a.mime, a.size, a.created_at, a.description) for a in fx.assets])
        con.executemany("INSERT INTO sidebar_entries(title, order_idx) VALUES (?,?)",
                        [(t, i) for i, t in enumerate(fx.sidebar)])
        con.commit()
        # Write scenarios' trigger counts depend on the FTS segment phase:
        # the first FTS write pays a crisis merge whose size follows the
        # fixture. One segment per index makes them independent of it.
        for fts in ("blocks_fts", "pages_fts"):
            con.execute(f"INSERT INTO {fts}({fts}) VALUES('optimize')")
        con.commit()
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        con.close()


def _build_into(target: Path, seed: int, scale: float) -> None:
    fd, tmp_name = tempfile.mkstemp(suffix=".sqlite3", dir=target.parent)
    os.close(fd)
    tmp = Path(tmp_name)
    tmp.unlink()  # init_db wants to create it
    try:
        build(tmp, seed, scale)
        tmp.replace(target)
    finally:
        for p in (tmp, Path(f"{tmp}-wal"), Path(f"{tmp}-shm")):
            p.unlink(missing_ok=True)


def _mtimes(paths: Iterable[Path]) -> dict[str, float]:
    return {p.name: p.stat().st_mtime for p in paths}


def _prune(d: Path, keep: Path) -> None:
    """Fixtures unused for about a week, and temp DBs a killed build left."""
    now = time.time()
    fixtures = stale_entries(_mtimes(d.glob("fixture-*.sqlite3")), now, {keep.name}, UNUSED_FOR_S)
    for name in fixtures:
        for suffix in ("", "-wal", "-shm"):
            (d / f"{name}{suffix}").unlink(missing_ok=True)
    for name in stale_entries(_mtimes(d.glob("tmp*.sqlite3*")), now, set(), ORPHAN_AFTER_S):
        (d / name).unlink(missing_ok=True)


def cached_fixture(seed: int = 1, scale: float = 1.0) -> Path:
    target = cache_dir() / f"fixture-{cache_key(seed, scale)}.sqlite3"
    with cache_lock("cache", "the fixture cache"):
        if not target.exists():
            _build_into(target, seed, scale)
        os.utime(target)  # the use marker _prune reads
        _prune(target.parent, target)
    return target

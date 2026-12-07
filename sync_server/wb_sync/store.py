"""同步服务的存储：SQLite（标准库 sqlite3），一个文件 sync.db。

records：每条数据的最新版本（kind + uid 唯一），rev 是这条数据的版本号，seq 是全局递增序号（拉取游标）。
history：每次写入都追加一份（只增不改），误删、冲突覆盖后可以从这里找回。
tokens：设备令牌，只存 SHA-256，不存明文。
"""
from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
import threading
import time
from pathlib import Path

KINDS = ("project", "requirement", "experiment")
MAX_RECORD_BYTES = 256 * 1024

SCHEMA = """
CREATE TABLE IF NOT EXISTS records(
  kind TEXT NOT NULL, uid TEXT NOT NULL, rev INTEGER NOT NULL, seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, updated_at REAL NOT NULL, device TEXT NOT NULL,
  PRIMARY KEY(kind, uid));
CREATE INDEX IF NOT EXISTS records_seq ON records(seq);
CREATE TABLE IF NOT EXISTS history(
  seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, uid TEXT NOT NULL, rev INTEGER NOT NULL, deleted INTEGER NOT NULL,
  data TEXT NOT NULL, updated_at REAL NOT NULL, device TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, hash TEXT NOT NULL UNIQUE,
  created REAL NOT NULL, last_used REAL, last_ip TEXT, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
"""


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, data_dir: Path):
        self.dir = Path(data_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path = self.dir / "sync.db"
        self._lock = threading.Lock()
        self.db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript(SCHEMA)

    # ------------------------------------------------------------ 令牌
    def add_token(self, name: str) -> str:
        token = "wbs_" + secrets.token_urlsafe(32)
        with self._lock:
            self.db.execute("INSERT INTO tokens(name, hash, created) VALUES(?,?,?)", (name, _hash(token), time.time()))
        return token

    def list_tokens(self) -> list[dict]:
        rows = self.db.execute("SELECT name, created, last_used, last_ip, revoked FROM tokens ORDER BY id").fetchall()
        return [{"name": r[0], "created": r[1], "last_used": r[2], "last_ip": r[3], "revoked": bool(r[4])} for r in rows]

    def revoke_token(self, name: str) -> bool:
        with self._lock:
            return self.db.execute("UPDATE tokens SET revoked=1 WHERE name=?", (name,)).rowcount > 0

    def check_token(self, token: str, ip: str) -> str | None:
        """返回设备名；令牌无效或已吊销返回 None。"""
        if not token:
            return None
        row = self.db.execute("SELECT id, name, revoked FROM tokens WHERE hash=?", (_hash(token),)).fetchone()
        if not row or row[2]:
            return None
        with self._lock:
            self.db.execute("UPDATE tokens SET last_used=?, last_ip=? WHERE id=?", (time.time(), ip, row[0]))
        return row[1]

    # ------------------------------------------------------------ 数据
    def seq(self) -> int:
        r = self.db.execute("SELECT v FROM meta WHERE k='seq'").fetchone()
        return int(r[0]) if r else 0

    def pull(self, since: int, limit: int) -> tuple[list[dict], int, bool]:
        rows = self.db.execute(
            "SELECT kind, uid, rev, seq, deleted, data, updated_at, device FROM records WHERE seq > ? ORDER BY seq LIMIT ?",
            (since, limit + 1)).fetchall()
        more = len(rows) > limit
        rows = rows[:limit]
        out = [self._row(r) for r in rows]
        nxt = rows[-1][3] if rows else max(since, 0)
        return out, nxt, more

    @staticmethod
    def _row(r) -> dict:
        return {"kind": r[0], "uid": r[1], "rev": r[2], "seq": r[3], "deleted": bool(r[4]), "data": json.loads(r[5]),
                "updated_at": r[6], "device": r[7]}

    def get(self, kind: str, uid: str) -> dict | None:
        r = self.db.execute("SELECT kind, uid, rev, seq, deleted, data, updated_at, device FROM records WHERE kind=? AND uid=?",
                            (kind, uid)).fetchone()
        return self._row(r) if r else None

    def push(self, items: list[dict], device: str) -> list[dict]:
        """乐观并发：base_rev 等于服务器当前 rev 才接受；否则返回冲突和服务器上的版本。"""
        results = []
        with self._lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                seq = self.seq()
                for it in items:
                    kind, uid, base = it["kind"], it["uid"], int(it.get("base_rev", 0))
                    deleted = bool(it.get("deleted", False))
                    data = json.dumps(it.get("data") or {}, ensure_ascii=False, sort_keys=True)
                    cur = self.db.execute("SELECT rev, deleted, data FROM records WHERE kind=? AND uid=?", (kind, uid)).fetchone()
                    if cur and cur[0] != base:
                        if bool(cur[1]) == deleted and cur[2] == data:   # 重试 / 内容相同：不算冲突
                            results.append({"kind": kind, "uid": uid, "status": "noop", "rev": cur[0]})
                        else:
                            results.append({"kind": kind, "uid": uid, "status": "conflict", "rev": cur[0], "server": self.get(kind, uid)})
                        continue
                    if not cur and base != 0:
                        # 本机以为服务器上有（base_rev>0），实际没有：服务器数据被清过。当新数据接受
                        pass
                    rev = (cur[0] if cur else 0) + 1
                    seq += 1
                    now = time.time()
                    self.db.execute(
                        "INSERT INTO records(kind, uid, rev, seq, deleted, data, updated_at, device) VALUES(?,?,?,?,?,?,?,?) "
                        "ON CONFLICT(kind, uid) DO UPDATE SET rev=excluded.rev, seq=excluded.seq, deleted=excluded.deleted, "
                        "data=excluded.data, updated_at=excluded.updated_at, device=excluded.device",
                        (kind, uid, rev, seq, int(deleted), data, now, device))
                    self.db.execute("INSERT INTO history(seq, kind, uid, rev, deleted, data, updated_at, device) VALUES(?,?,?,?,?,?,?,?)",
                                    (seq, kind, uid, rev, int(deleted), data, now, device))
                    results.append({"kind": kind, "uid": uid, "status": "ok", "rev": rev, "seq": seq})
                self.db.execute("INSERT INTO meta(k, v) VALUES('seq', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (str(seq),))
                self.db.execute("COMMIT")
            except Exception:
                self.db.execute("ROLLBACK")
                raise
        return results

    def history(self, kind: str, uid: str, limit: int = 50) -> list[dict]:
        rows = self.db.execute("SELECT kind, uid, rev, seq, deleted, data, updated_at, device FROM history "
                               "WHERE kind=? AND uid=? ORDER BY seq DESC LIMIT ?", (kind, uid, limit)).fetchall()
        return [self._row(r) for r in rows]

    def stats(self) -> dict:
        c = dict(self.db.execute("SELECT kind, COUNT(*) FROM records WHERE deleted=0 GROUP BY kind").fetchall())
        return {"seq": self.seq(), "records": c, "history": self.db.execute("SELECT COUNT(*) FROM history").fetchone()[0],
                "devices": len(self.list_tokens())}

    # ------------------------------------------------------------ 备份
    def backup(self, dest_dir: Path, keep: int = 30) -> Path:
        """在线备份（sqlite3 backup API，服务不用停）。保留最近 keep 份。"""
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / f"sync-{time.strftime('%Y%m%d-%H%M%S')}.db"
        with sqlite3.connect(dest) as out:
            self.db.backup(out)
        old = sorted(dest_dir.glob("sync-*.db"))[:-keep] if keep > 0 else []
        for f in old:
            f.unlink()
        return dest

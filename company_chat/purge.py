# SPDX-License-Identifier: AGPL-3.0-only
"""单节点清理会话正文、检索数据和不再使用的附件。"""

from __future__ import annotations

import logging

from synapse.api.room_versions import KNOWN_ROOM_VERSIONS
from synapse.events import make_event_from_json
from synapse.synapse_rust.events import redact_event
from synapse.util.json import json_encoder
from twisted.internet.defer import DeferredLock

logger = logging.getLogger(__name__)
BATCH = 200


def _clear_bodies(txn, ids: list[str]) -> None:
    # 按房间版本保留 Matrix 事件链必需的字段，例如撤回操作所指向的事件编号。
    txn.execute(
        """SELECT j.event_id, j.json, r.room_version FROM event_json j
           JOIN rooms r USING (room_id) WHERE j.event_id = ANY(?) FOR UPDATE OF j""", (ids,),
    )
    updates = []
    for event_id, raw, version in txn.fetchall():
        room_version = KNOWN_ROOM_VERSIONS[version]
        event = make_event_from_json(raw, room_version)
        clean = redact_event(event).get_pdu_json()
        clean.pop("unsigned", None)
        value = json_encoder.encode(clean)
        if make_event_from_json(value, room_version).event_id != event_id:
            raise ValueError("清理会改变 Matrix 事件编号，已取消本批操作")
        updates.append((value, event_id))
    txn.execute_batch("UPDATE event_json SET json = ? WHERE event_id = ?", updates)
    txn.execute(
        """UPDATE events SET content = NULL, unrecognized_keys = NULL, contains_url = FALSE
           WHERE event_id = ANY(?)""", (ids,),
    )


def _queue_files(txn, ids: list[str], server_name: str) -> None:
    txn.execute("DELETE FROM company.files WHERE event_id = ANY(?) RETURNING media_id", (ids,))
    media_ids = list({row[0] for row in txn.fetchall()})
    if not media_ids:
        return

    # 仍被其他消息使用的附件不处理。头像只删除旧归档副本，保留原件。
    txn.execute(
        """INSERT INTO company.pending_media (media_id, remove_original)
           SELECT id, NOT EXISTS (SELECT 1 FROM profiles WHERE avatar_url = uri)
                      AND NOT EXISTS (SELECT 1 FROM room_stats_state WHERE avatar = uri)
                      AND NOT EXISTS (SELECT 1 FROM current_state_events c
                          JOIN room_memberships m USING (event_id)
                          WHERE c.type = 'm.room.member' AND m.avatar_url = uri)
           FROM (SELECT id, ? || id AS uri FROM unnest(?::text[]) id) media
           WHERE NOT EXISTS (SELECT 1 FROM company.files f WHERE f.media_id = id)
           ON CONFLICT (media_id) DO UPDATE SET remove_original = EXCLUDED.remove_original, retry_at = now()
           RETURNING media_id, remove_original""",
        ("mxc://" + server_name + "/", media_ids),
    )
    originals = [media for media, remove in txn.fetchall() if remove]
    if originals:
        for table in ("local_media_repository", "local_media_repository_thumbnails", "local_media_repository_url_cache"):
            txn.execute(f"DELETE FROM {table} WHERE media_id = ANY(?)", (originals,))


def _finish_files(txn, done: list[str], failed: list[str]) -> None:
    if done:
        txn.execute("DELETE FROM company.pending_media WHERE media_id = ANY(?)", (done,))
    if failed:
        txn.execute(
            "UPDATE company.pending_media SET retry_at = now() + interval '30 seconds' WHERE media_id = ANY(?)",
            (failed,),
        )


class HistoryPurge:
    def __init__(self, api, files):
        self.api = api
        self.files = files
        self.lock = DeferredLock()
        api.looping_background_call(self.run, 1000, desc="company.expire_history")

    def _batch(self, txn, room_id):
        txn.execute(
            """SELECT m.event_id, m.room_id FROM company.history h
               JOIN company.messages m USING (room_id)
               WHERE m.sent_ms < company.cutoff(h.before_ms, h.lifetime_ms)
               AND (?::text IS NULL OR h.room_id = ?) LIMIT ? FOR UPDATE OF m""",
            (room_id, room_id, BATCH),
        )
        rows = txn.fetchall()
        if rows:
            ids = [row[0] for row in rows]
            _queue_files(txn, ids, self.api.server_name)
            _clear_bodies(txn, ids)
            # 使用 Synapse 的撤回逻辑同步清理表情、编辑和话题索引。
            txn.execute("SELECT event_id FROM event_relations WHERE event_id = ANY(?)", (ids,))
            related = {item[0] for item in txn.fetchall()}
            for event, room in rows:
                if event in related:
                    self.api._hs.get_datastores().persist_events._handle_redact_relations(txn, room, event)
                self.api._store.invalidate_get_event_cache_after_txn(txn, event)
            for room in {row[1] for row in rows}:
                self.api._store._invalidate_caches_for_room_events_and_stream(txn, room)
            for table in ("event_search", "event_labels", "event_expiry", "event_push_actions",
                          "event_push_actions_staging", "company.message_reads", "company.messages"):
                txn.execute(f"DELETE FROM {table} WHERE event_id = ANY(?)", (ids,))

        txn.execute(
            """SELECT media_id, remove_original FROM company.pending_media
               WHERE retry_at <= now() ORDER BY retry_at LIMIT ?""", (BATCH,),
        )
        return len(rows), txn.fetchall()

    async def run(self, room_id=None) -> None:
        if room_id is None and self.lock.locked:
            return
        async with self.lock:
            try:
                while True:
                    count, pending = await self.api.run_db_interaction("company.purge", self._batch, room_id)
                    done, failed = [], []
                    for media_id, remove_original in pending:
                        try:
                            await self.api.defer_to_thread(self.files.remove, media_id, remove_original)
                            done.append(media_id)
                        except OSError:
                            logger.exception("删除附件失败，将自动重试")
                            failed.append(media_id)
                    if pending:
                        await self.api.run_db_interaction("company.purge_files", _finish_files, done, failed)
                    if room_id is None or (count < BATCH and len(pending) < BATCH):
                        break
            except Exception:
                # 清空边界已经提交，重发清空会误删后来的消息。由定时任务按原边界重试。
                logger.exception("清理聊天记录失败，将按已提交的清空边界重试")

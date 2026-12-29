-- ═══════════════════════════════════════════════════════════════
-- 交卷幂等标识与内容摘要：
--   - attempt_id 允许 NULL（历史数据兼容），UNIQUE(user_id, attempt_id)
--     在 SQLite 中允许多个 NULL，不影响历史行与并行练习。
--   - submit_digest 用于识别「同一 attempt、不同内容」的重放，返回 409。
-- 配合单次 db.batch() 原子事务，后续语句通过 (user_id, attempt_id)
-- 子查询引用本次会话 ID，不依赖 batch 内无法取得的 last_row_id。
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE practice_sessions ADD COLUMN attempt_id TEXT;
ALTER TABLE practice_sessions ADD COLUMN submit_digest TEXT;

CREATE UNIQUE INDEX idx_practice_sessions_user_attempt
    ON practice_sessions(user_id, attempt_id);

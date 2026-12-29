-- ═══════════════════════════════════════════════════════════════
-- 紧凑作答与错题统计汇总：
--   - practice_sessions.answers_json 保存有序逐题作答（version 字段便于演进），
--     新交卷不再逐题写 practice_answers（省 3 rows/题的表+索引写入）。
--   - wrong_book 维护 error_count / correct_count / streak，避免列表每行
--     执行 4 个相关子查询；历史数据按既有 practice_answers 回填。
--   - practice_answers 表保留用于历史审计与回退读取。
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE practice_sessions ADD COLUMN answers_json TEXT;
ALTER TABLE wrong_book ADD COLUMN error_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wrong_book ADD COLUMN correct_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wrong_book ADD COLUMN streak INTEGER NOT NULL DEFAULT 0;

-- 回填历史会话的作答明细，保持 pa.id 顺序
UPDATE practice_sessions
SET answers_json = COALESCE((
    SELECT json_object('version', 1, 'answers', json_group_array(json_object(
        'question_id', a.question_id,
        'selected_answer', a.selected_answer,
        'correct_answer', a.correct_answer,
        'is_correct', a.is_correct
    )))
    FROM (SELECT * FROM practice_answers WHERE session_id = practice_sessions.id ORDER BY id) a
    HAVING COUNT(*) > 0
), '{"version":1,"answers":[]}')
WHERE answers_json IS NULL;

-- 回填历史错题统计与当前连续答对数
UPDATE wrong_book
SET error_count = COALESCE((
        SELECT COUNT(*) FROM practice_answers pa
        JOIN practice_sessions ps ON pa.session_id = ps.id
        WHERE ps.user_id = wrong_book.user_id
          AND pa.question_id = wrong_book.question_id
          AND pa.is_correct = 0
    ), 0),
    correct_count = COALESCE((
        SELECT COUNT(*) FROM practice_answers pa
        JOIN practice_sessions ps ON pa.session_id = ps.id
        WHERE ps.user_id = wrong_book.user_id
          AND pa.question_id = wrong_book.question_id
          AND pa.is_correct = 1
    ), 0),
    streak = COALESCE((
        SELECT COUNT(*) FROM practice_answers pa3
        JOIN practice_sessions ps3 ON pa3.session_id = ps3.id
        WHERE ps3.user_id = wrong_book.user_id
          AND pa3.question_id = wrong_book.question_id
          AND pa3.id > COALESCE((
              SELECT MAX(pa4.id) FROM practice_answers pa4
              JOIN practice_sessions ps4 ON pa4.session_id = ps4.id
              WHERE ps4.user_id = wrong_book.user_id
                AND pa4.question_id = wrong_book.question_id
                AND (pa4.is_correct IS NULL OR pa4.is_correct <> 1)
          ), 0)
    ), 0);

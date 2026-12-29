-- ═══════════════════════════════════════════════════════════════
-- 按 (bank_id, type) 维护有序候选题目 ID 池：
--   抽题时从池中做无偏随机取样，再用主键 IN (...) 取题，
--   把 ORDER BY RANDOM() 的「全题型扫描」降为「实际抽题数 + 1」。
--   写路径统一由 lib/banks.ts 的 recountBank() 同步刷新池。
--   本迁移按现有数据回填，线上无需额外初始化脚本。
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE question_pools (
    bank_id       INTEGER PRIMARY KEY,
    single_ids    TEXT NOT NULL DEFAULT '[]',
    multiple_ids  TEXT NOT NULL DEFAULT '[]',
    truefalse_ids TEXT NOT NULL DEFAULT '[]',
    FOREIGN KEY (bank_id) REFERENCES question_banks(id) ON DELETE CASCADE
);

INSERT INTO question_pools (bank_id, single_ids, multiple_ids, truefalse_ids)
SELECT qb.id,
       COALESCE((SELECT json_group_array(id) FROM (
           SELECT id FROM questions WHERE bank_id = qb.id AND type = 'single' ORDER BY id
       )), '[]'),
       COALESCE((SELECT json_group_array(id) FROM (
           SELECT id FROM questions WHERE bank_id = qb.id AND type = 'multiple' ORDER BY id
       )), '[]'),
       COALESCE((SELECT json_group_array(id) FROM (
           SELECT id FROM questions WHERE bank_id = qb.id AND type = 'truefalse' ORDER BY id
       )), '[]')
FROM question_banks qb;

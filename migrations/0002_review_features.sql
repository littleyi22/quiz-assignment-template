ALTER TABLE assignments ADD COLUMN bonus_qids TEXT NOT NULL DEFAULT '';
ALTER TABLE assignments ADD COLUMN require_similar INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS remedial_questions (
  quiz_id     TEXT NOT NULL,
  qid         INTEGER NOT NULL,           -- 對應原試卷的題號
  tag         TEXT,                       -- 主題標籤
  title       TEXT NOT NULL,              -- 模擬試題題幹（可含 HTML）
  options     TEXT NOT NULL,              -- JSON 陣列，四個選項
  answer      INTEGER NOT NULL,           -- 正確選項索引 0~3
  explanation TEXT,                       -- 詳細解析
  PRIMARY KEY (quiz_id, qid)
);

-- AI 解題個人化詳解快取（依試題＋學生選項＋是否為模擬題快取）
CREATE TABLE IF NOT EXISTS ai_explanations (
  quiz_id     TEXT NOT NULL,
  qid         INTEGER NOT NULL,
  choice      INTEGER NOT NULL,           -- -1 表示未作答，0~3 表示選項
  is_remedial INTEGER NOT NULL DEFAULT 0, -- 0: 原試題, 1: 錯題模擬再練習
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (quiz_id, qid, choice, is_remedial)
);

-- AI 解題點擊統計（依派卷＋作答紀錄＋題號記錄，供老師後台檢視熱點）
CREATE TABLE IF NOT EXISTS ai_explain_logs (
  assignment_code TEXT NOT NULL,
  attempt_id      INTEGER NOT NULL,
  qid             INTEGER NOT NULL,
  is_remedial     INTEGER NOT NULL DEFAULT 0,
  clicks          INTEGER NOT NULL DEFAULT 1,
  last_clicked_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, qid, is_remedial)
);
CREATE INDEX IF NOT EXISTS idx_ai_logs_code ON ai_explain_logs (assignment_code);

-- AI 類似題題庫快取（依試題＋題號＋第幾題變體快取，全班共用第 1 題，再按可出第 2、3 題）
CREATE TABLE IF NOT EXISTS ai_similar_questions (
  quiz_id     TEXT NOT NULL,
  qid         INTEGER NOT NULL,
  variant     INTEGER NOT NULL DEFAULT 1,
  title       TEXT NOT NULL,
  options     TEXT NOT NULL,
  answer      INTEGER NOT NULL,
  explanation TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (quiz_id, qid, variant)
);

-- 學生 AI 類似題作答紀錄（供老師後台追蹤錯題是否完成補救練習）
CREATE TABLE IF NOT EXISTS ai_similar_attempts (
  attempt_id  INTEGER NOT NULL,
  qid         INTEGER NOT NULL,
  variant     INTEGER NOT NULL DEFAULT 1,
  choice      INTEGER NOT NULL,
  is_correct  INTEGER NOT NULL DEFAULT 0,
  answered_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, qid, variant)
);

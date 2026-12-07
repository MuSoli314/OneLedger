-- ============================================================
-- 一笔 OneLedger · 离线优先同步结构（云端部分）
-- 用法：Supabase 后台 → SQL Editor → New query → 全部粘贴 → Run
--
-- 这是「本地优先」改造中唯一一次改云端结构：
--   给每张业务表加同步字段 sync_id / updated_at / deleted_at，
--   并建立 sync_meta 表记录结构版本。
-- 以后你再加新需求改表结构，可以先在本地改、自己测，等定稿了再来这里一次性改云端。
--
-- 脚本可重复执行（IF NOT EXISTS / 幂等 UPDATE），不会丢失任何数据。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 给业务表加同步字段（已有字段自动跳过）
-- ------------------------------------------------------------

-- sync_id：全局唯一码。本地生成的记录带它，同步时靠它认出「同一条」。
-- 现有老记录用 gen_random_uuid() 补上，一条都不会漏。
ALTER TABLE expenses           ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE categories         ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE subcategories      ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE subcategory_rules  ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE budgets            ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE payment_methods    ADD COLUMN IF NOT EXISTS sync_id TEXT;
ALTER TABLE tx_types           ADD COLUMN IF NOT EXISTS sync_id TEXT;

-- updated_at：最后修改时间，冲突时「较晚的赢」
ALTER TABLE expenses           ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE categories         ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE subcategories      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE subcategory_rules  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE budgets            ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE payment_methods    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE tx_types           ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE day_attributes     ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE month_attributes   ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

-- deleted_at：墓碑标记。删记录不物理删，只填时间，保证删除能同步到另一端。
ALTER TABLE expenses           ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE categories         ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE subcategories      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE subcategory_rules  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE budgets            ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE payment_methods    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE tx_types           ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- ------------------------------------------------------------
-- 2. 给现有老记录补齐 sync_id / updated_at（只填空的，不动已有值）
-- ------------------------------------------------------------
UPDATE expenses          SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE categories        SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE subcategories     SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE subcategory_rules SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE budgets           SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE payment_methods   SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;
UPDATE tx_types          SET sync_id = gen_random_uuid() WHERE sync_id IS NULL;

UPDATE expenses          SET updated_at = COALESCE(created_at, now()) WHERE updated_at IS NULL;
UPDATE categories        SET updated_at = now() WHERE updated_at IS NULL;
UPDATE subcategories     SET updated_at = now() WHERE updated_at IS NULL;
UPDATE subcategory_rules SET updated_at = now() WHERE updated_at IS NULL;
UPDATE budgets           SET updated_at = now() WHERE updated_at IS NULL;
UPDATE payment_methods   SET updated_at = now() WHERE updated_at IS NULL;
UPDATE tx_types          SET updated_at = now() WHERE updated_at IS NULL;
UPDATE day_attributes    SET updated_at = now() WHERE updated_at IS NULL;
UPDATE month_attributes  SET updated_at = now() WHERE updated_at IS NULL;

-- 让 user_id 自动取当前登录用户（同步 upsert 时不用手动传，也更安全）
ALTER TABLE expenses           ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE categories         ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE subcategories      ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE subcategory_rules  ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE budgets            ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE payment_methods    ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE tx_types           ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE day_attributes     ALTER COLUMN user_id SET DEFAULT auth.uid();
ALTER TABLE month_attributes   ALTER COLUMN user_id SET DEFAULT auth.uid();

-- ------------------------------------------------------------
-- 3. 唯一索引（保证 sync_id 不重复，加速同步对账）
-- ------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_sync_id          ON expenses(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_sync_id        ON categories(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_subcategories_sync_id     ON subcategories(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_subcategory_rules_sync_id ON subcategory_rules(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budgets_sync_id           ON budgets(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_methods_sync_id   ON payment_methods(sync_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_types_sync_id          ON tx_types(sync_id);

-- 加速「查某用户某时间之后的变更」
CREATE INDEX IF NOT EXISTS idx_expenses_updated ON expenses(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_categories_updated ON categories(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_subcategories_updated ON subcategories(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_subcategory_rules_updated ON subcategory_rules(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_budgets_updated ON budgets(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_payment_methods_updated ON payment_methods(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tx_types_updated ON tx_types(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_day_attributes_updated ON day_attributes(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_month_attributes_updated ON month_attributes(user_id, updated_at);

-- ------------------------------------------------------------
-- 4. 结构版本表：记录云端表结构版本，与本地比对
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
ALTER TABLE sync_meta ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "sync_meta_read" ON sync_meta;
CREATE POLICY "sync_meta_read" ON sync_meta FOR SELECT TO authenticated USING (true);
GRANT SELECT ON sync_meta TO authenticated;

-- 云端结构版本：1 = 加了同步字段（与本地 LOCAL_SCHEMA_VERSION 对应）
INSERT INTO sync_meta (key, value) VALUES ('schema_version', '1')
  ON CONFLICT(key) DO UPDATE SET value = '1';

-- ------------------------------------------------------------
-- 5. 字段注释（Supabase 表编辑器可见）
-- ------------------------------------------------------------
COMMENT ON COLUMN expenses.sync_id IS '全局唯一码，本地与云端同步对账用；自增 id 各管各的';
COMMENT ON COLUMN expenses.updated_at IS '最后修改时间，同步冲突时较晚者胜';
COMMENT ON COLUMN expenses.deleted_at IS '墓碑标记：非空=已删除（不物理删，保证删除能同步）';
COMMENT ON TABLE sync_meta IS '云端表结构版本号，与本地比对；不一致时提示客户端更新';

-- ============================================================
-- 执行完上述内容后，回到应用点「同步」按钮即可。
-- 首次会自动把云端账本全量拉到本地，之后日常使用完全离线。
-- ============================================================

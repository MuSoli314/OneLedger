-- ============================================================
-- 一笔 OneLedger · Supabase 建表脚本（第 1 步）
-- 用法：Supabase 后台左侧 → SQL Editor → New query → 全部粘贴 → 点 Run
-- 只需执行一次。重复执行是安全的（IF NOT EXISTS / DROP POLICY IF EXISTS / COMMENT）。
-- 每张表的建表语句后面紧跟该表的字段注释（COMMENT，会存进数据库，Supabase 表编辑器可见）。
-- ============================================================

-- ------------------------------------------------------------
-- 0. 业务数据表（每张都带 user_id，实现多端共享 + 用户隔离）
-- ------------------------------------------------------------

-- 消费记录：每一笔账一行
CREATE TABLE IF NOT EXISTS expenses (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户（关联登录账号）；删号时其账目一并删除
  amount DOUBLE PRECISION NOT NULL,                                  -- 金额（两位小数；算式结果也存这里）
  category_l1 TEXT NOT NULL,                                         -- 一级分类（大类）名称
  category_l2 TEXT NOT NULL,                                         -- 二级分类（小类）名称
  date TEXT NOT NULL,                                                -- 记账日期，本地日期 YYYY-MM-DD（用文本避开 UTC 时区跑偏）
  note TEXT NOT NULL DEFAULT '',                                     -- 备注，可为空字符串
  payment_method TEXT NOT NULL DEFAULT '',                           -- 支付方式名称（对应 payment_methods.name）；空=未指定
  type TEXT NOT NULL DEFAULT 'expense',                              -- 收支类型代号（对应 tx_types.code）：expense 支出 / income 收入 / ignore 不计；统计只算支出
  is_non_daily INTEGER NOT NULL DEFAULT 0,                           -- 是否「非日常」支出：1=是，0=否（日常/非日常分开统计）
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()                      -- 记录创建时间（带时区时间戳）
);
CREATE INDEX IF NOT EXISTS idx_expenses_user_date ON expenses(user_id, date);
COMMENT ON TABLE expenses IS '每一笔账一行；支出统计只算 type=expense 的记录';
COMMENT ON COLUMN expenses.id IS '主键，自增唯一编号';
COMMENT ON COLUMN expenses.user_id IS '所属用户（关联 auth.users）；删号时级联删除';
COMMENT ON COLUMN expenses.amount IS '金额，两位小数；算式结果也存这里';
COMMENT ON COLUMN expenses.category_l1 IS '一级分类（大类）名称';
COMMENT ON COLUMN expenses.category_l2 IS '二级分类（小类）名称';
COMMENT ON COLUMN expenses.date IS '记账日期，本地日期 YYYY-MM-DD（文本存储，避开 UTC 时区跑偏）';
COMMENT ON COLUMN expenses.note IS '备注，可为空字符串';
COMMENT ON COLUMN expenses.payment_method IS '支付方式名称（对应 payment_methods.name）；空=未指定';
COMMENT ON COLUMN expenses.type IS '收支类型代号（对应 tx_types.code）：expense/income/ignore；统计只算 expense';
COMMENT ON COLUMN expenses.is_non_daily IS '是否非日常支出：1=是，0=否；日常/非日常分开统计';
COMMENT ON COLUMN expenses.created_at IS '记录创建时间（带时区时间戳）';

-- 大类：一级分类
CREATE TABLE IF NOT EXISTS categories (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  name TEXT NOT NULL,                                                -- 大类名称（同一用户下不重复）
  icon TEXT NOT NULL DEFAULT '📂',                                    -- 大类图标（emoji）
  sort_order INTEGER NOT NULL DEFAULT 0,                             -- 显示顺序，数字越小越靠前
  is_default INTEGER NOT NULL DEFAULT 1,                             -- 是否参与「添加某天」自动记账：1=勾选，其下默认小类才会被自动添加
  UNIQUE (user_id, name)                                             -- 约束：同一用户下大类名称唯一
);
COMMENT ON TABLE categories IS '一级分类';
COMMENT ON COLUMN categories.id IS '主键，自增唯一编号';
COMMENT ON COLUMN categories.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN categories.name IS '大类名称（同一用户下唯一）';
COMMENT ON COLUMN categories.icon IS '大类图标（emoji）';
COMMENT ON COLUMN categories.sort_order IS '显示顺序，数字越小越靠前';
COMMENT ON COLUMN categories.is_default IS '是否参与「添加某天」自动记账：1=勾选，其下默认小类才会被自动添加';

-- 小类：二级分类（含默认值模板）
CREATE TABLE IF NOT EXISTS subcategories (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  category_id BIGINT NOT NULL REFERENCES categories(id) ON DELETE CASCADE, -- 所属大类 ID；删大类时其下小类一并删除
  name TEXT NOT NULL,                                                -- 小类名称
  is_default INTEGER NOT NULL DEFAULT 0,                             -- 是否为默认小类：1=自动记账时会被自动添加
  sort_order INTEGER NOT NULL DEFAULT 0,                             -- 显示顺序，数字越小越靠前
  default_payment_method TEXT NOT NULL DEFAULT '',                    -- 默认支付方式，添加时自动预填
  default_is_non_daily INTEGER NOT NULL DEFAULT 0,                   -- 默认「非日常」标记：1=是，0=否
  default_amount DOUBLE PRECISION NOT NULL DEFAULT 0,                -- 默认金额（无规则命中时的兜底）
  default_note TEXT NOT NULL DEFAULT '',                             -- 默认备注，添加时自动预填
  default_type TEXT NOT NULL DEFAULT 'expense'                       -- 默认收支类型代号（对应 tx_types.code）
);
COMMENT ON TABLE subcategories IS '二级分类，含新记录的默认值模板';
COMMENT ON COLUMN subcategories.id IS '主键，自增唯一编号';
COMMENT ON COLUMN subcategories.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN subcategories.category_id IS '所属大类 ID；删大类时其下小类一并删除';
COMMENT ON COLUMN subcategories.name IS '小类名称';
COMMENT ON COLUMN subcategories.is_default IS '是否默认小类：1=自动记账时会被自动添加';
COMMENT ON COLUMN subcategories.sort_order IS '显示顺序，数字越小越靠前';
COMMENT ON COLUMN subcategories.default_payment_method IS '默认支付方式，添加记录时自动预填';
COMMENT ON COLUMN subcategories.default_is_non_daily IS '默认非日常标记：1=是，0=否';
COMMENT ON COLUMN subcategories.default_amount IS '默认金额（无条件规则命中时的兜底）';
COMMENT ON COLUMN subcategories.default_note IS '默认备注，添加记录时自动预填';
COMMENT ON COLUMN subcategories.default_type IS '默认收支类型代号（对应 tx_types.code）';

-- 小类条件规则：小类金额的唯一来源（从上往下匹配，命中第一条即用）
CREATE TABLE IF NOT EXISTS subcategory_rules (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  subcategory_id BIGINT NOT NULL REFERENCES subcategories(id) ON DELETE CASCADE, -- 所属小类 ID；删小类时规则一并删除
  sort_order INTEGER NOT NULL DEFAULT 0,                             -- 优先级：数字越小越先匹配
  enabled INTEGER NOT NULL DEFAULT 1,                                -- 是否启用：1=启用，0=勾选被取消（规则保留但不参与匹配）
  conditions TEXT NOT NULL DEFAULT '[]',                             -- 条件列表（JSON，如 [{"kind":"workday"}]）；[]=总是匹配。kind：workday 工作日/rest 休息日/weekday 每周几/monthday 每月几号/annual 每年某日；同类多值=或，不同类叠加=且
  amount DOUBLE PRECISION NOT NULL DEFAULT 0                         -- 命中后采用的金额
);
COMMENT ON TABLE subcategory_rules IS '小类金额的唯一来源：从上往下匹配，命中第一条即用';
COMMENT ON COLUMN subcategory_rules.id IS '主键，自增唯一编号';
COMMENT ON COLUMN subcategory_rules.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN subcategory_rules.subcategory_id IS '所属小类 ID；删小类时规则一并删除';
COMMENT ON COLUMN subcategory_rules.sort_order IS '匹配优先级，数字越小越先匹配';
COMMENT ON COLUMN subcategory_rules.enabled IS '是否启用：1=启用，0=取消勾选（规则保留但不参与匹配）';
COMMENT ON COLUMN subcategory_rules.conditions IS '条件列表 JSON；[]=总是匹配。kind：workday/rest/weekday/monthday/annual；同类多值=或，不同类叠加=且';
COMMENT ON COLUMN subcategory_rules.amount IS '命中后采用的金额';

-- 月度预算：每月一个总预算数字
CREATE TABLE IF NOT EXISTS budgets (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  month TEXT NOT NULL,                                               -- 预算月份，格式 YYYY-MM
  amount DOUBLE PRECISION NOT NULL DEFAULT 0,                        -- 该月预算金额
  UNIQUE (user_id, month)                                            -- 约束：同一用户每月只有一条预算
);
COMMENT ON TABLE budgets IS '每月一个总预算数字';
COMMENT ON COLUMN budgets.id IS '主键，自增唯一编号';
COMMENT ON COLUMN budgets.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN budgets.month IS '预算月份，格式 YYYY-MM';
COMMENT ON COLUMN budgets.amount IS '该月预算金额';

-- 支付方式
CREATE TABLE IF NOT EXISTS payment_methods (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  name TEXT NOT NULL,                                                -- 支付方式名称（同一用户下不重复）
  icon TEXT NOT NULL DEFAULT '💳',                                    -- 图标（emoji）
  sort_order INTEGER NOT NULL DEFAULT 0,                             -- 显示顺序，数字越小越靠前
  UNIQUE (user_id, name)                                             -- 约束：同一用户下名称唯一
);
COMMENT ON TABLE payment_methods IS '支付方式配置';
COMMENT ON COLUMN payment_methods.id IS '主键，自增唯一编号';
COMMENT ON COLUMN payment_methods.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN payment_methods.name IS '支付方式名称（同一用户下唯一）';
COMMENT ON COLUMN payment_methods.icon IS '图标（emoji）';
COMMENT ON COLUMN payment_methods.sort_order IS '显示顺序，数字越小越靠前';

-- 收支类型配置（内置 + 用户自定义）
CREATE TABLE IF NOT EXISTS tx_types (
  id BIGSERIAL PRIMARY KEY,                                          -- 主键，自增唯一编号
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户；删号时级联删除
  code TEXT NOT NULL,                                                -- 内部代号：内置 expense/income/ignore，自定义为 t_<id>；记录里存的就是它
  name TEXT NOT NULL,                                                -- 显示名称（如「支出」「报销」）
  icon TEXT NOT NULL DEFAULT '💰',                                    -- 图标（emoji）
  category TEXT NOT NULL DEFAULT 'expense',                          -- 统计归属：expense=计入支出 / income=收入 / ignore=不计；只有 expense 参与支出统计
  sort_order INTEGER NOT NULL DEFAULT 0,                             -- 显示顺序，数字越小越靠前
  UNIQUE (user_id, code)                                             -- 约束：同一用户下代号唯一
);
COMMENT ON TABLE tx_types IS '收支类型配置（内置 + 自定义），决定记录的统计归属';
COMMENT ON COLUMN tx_types.id IS '主键，自增唯一编号';
COMMENT ON COLUMN tx_types.user_id IS '所属用户；删号时级联删除';
COMMENT ON COLUMN tx_types.code IS '内部代号：内置 expense/income/ignore，自定义 t_<id>；记录里存的就是它';
COMMENT ON COLUMN tx_types.name IS '显示名称（如「支出」「报销」）';
COMMENT ON COLUMN tx_types.icon IS '图标（emoji）';
COMMENT ON COLUMN tx_types.category IS '统计归属：expense=支出 / income=收入 / ignore=不计；只有 expense 参与支出统计';
COMMENT ON COLUMN tx_types.sort_order IS '显示顺序，数字越小越靠前';

-- 日期属性（日锁）：一人一天一行
CREATE TABLE IF NOT EXISTS day_attributes (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户（联合主键）；删号时级联删除
  date TEXT NOT NULL,                                                -- 日期 YYYY-MM-DD（联合主键）
  is_locked INTEGER NOT NULL DEFAULT 0,                              -- 日锁：1=锁定。某天最终锁定 = 月锁 OR 日锁
  PRIMARY KEY (user_id, date)                                        -- 联合主键：一人一天只有一行
);
COMMENT ON TABLE day_attributes IS '日期属性（日锁）：一人一天一行';
COMMENT ON COLUMN day_attributes.user_id IS '所属用户（联合主键）；删号时级联删除';
COMMENT ON COLUMN day_attributes.date IS '日期 YYYY-MM-DD（联合主键）';
COMMENT ON COLUMN day_attributes.is_locked IS '日锁：1=锁定；某天最终锁定 = 月锁 OR 日锁';

-- 月份属性（月锁）：一人一月一行
CREATE TABLE IF NOT EXISTS month_attributes (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, -- 所属用户（联合主键）；删号时级联删除
  month TEXT NOT NULL,                                               -- 月份 YYYY-MM（联合主键）
  is_locked INTEGER NOT NULL DEFAULT 0,                              -- 月锁：1=锁定，优先级高于日锁；整月锁不改日锁
  PRIMARY KEY (user_id, month)                                       -- 联合主键：一人一月只有一行
);
COMMENT ON TABLE month_attributes IS '月份属性（月锁）：一人一月一行，优先级高于日锁';
COMMENT ON COLUMN month_attributes.user_id IS '所属用户（联合主键）；删号时级联删除';
COMMENT ON COLUMN month_attributes.month IS '月份 YYYY-MM（联合主键）';
COMMENT ON COLUMN month_attributes.is_locked IS '月锁：1=锁定；整月锁不改日锁';

-- ------------------------------------------------------------
-- 1. 全局共享表（节假日数据，不分用户）
-- ------------------------------------------------------------

-- 节假日：只存特殊日期（法定放假 + 调休补班），查不到的日子按周一~周五判断
CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY,           -- 日期 YYYY-MM-DD（主键）
  year INTEGER NOT NULL,           -- 年份，便于按年管理/清理
  name TEXT NOT NULL DEFAULT '',   -- 节假日名称（如「春节」）；普通调休补班日可为空
  is_off_day INTEGER NOT NULL DEFAULT 0 -- 是否休息日：1=放假，0=调休补班（要上班）
);
COMMENT ON TABLE holidays IS '全局共享的节假日特殊日期（放假 + 调休补班）';
COMMENT ON COLUMN holidays.date IS '日期 YYYY-MM-DD（主键）';
COMMENT ON COLUMN holidays.year IS '年份，便于按年管理/清理';
COMMENT ON COLUMN holidays.name IS '节假日名称（如「春节」）；调休补班日可为空';
COMMENT ON COLUMN holidays.is_off_day IS '是否休息日：1=放假，0=调休补班（要上班）';

-- 节假日年份同步状态：记录每一年数据是否就绪、来源和检查时间
CREATE TABLE IF NOT EXISTS holiday_years (
  year INTEGER PRIMARY KEY,        -- 年份（主键）
  ready INTEGER NOT NULL DEFAULT 0,           -- 该年节假日是否已获取可用：1=就绪
  source TEXT NOT NULL DEFAULT '',            -- 数据来源标识（内置数据 / 接口名）
  fetched_at TEXT,                            -- 最近一次成功抓取的时间戳；未抓取为 NULL
  last_checked_at TEXT                        -- 最近一次检查是否需要更新的时间戳
);
COMMENT ON TABLE holiday_years IS '全局共享：每一年节假日数据的同步状态';
COMMENT ON COLUMN holiday_years.year IS '年份（主键）';
COMMENT ON COLUMN holiday_years.ready IS '该年节假日是否已获取可用：1=就绪';
COMMENT ON COLUMN holiday_years.source IS '数据来源标识（内置数据 / 接口名）';
COMMENT ON COLUMN holiday_years.fetched_at IS '最近一次成功抓取的时间戳；未抓取为 NULL';
COMMENT ON COLUMN holiday_years.last_checked_at IS '最近一次检查是否需要更新的时间戳';

-- ------------------------------------------------------------
-- 2. 授权 + 行级安全 RLS
-- ------------------------------------------------------------
-- 注意：用 SQL Editor 建的表，Supabase 默认不授予 anon/authenticated 角色权限，
-- 不补这一段，前端拿公开 key 访问会全部报 401（permission denied）。
-- RLS 策略会限制每个用户只能碰自己的行，所以这里的 GRANT 不会造成越权。
-- 自增主键（BIGSERIAL）依赖序列，表授权了但序列没授权时 INSERT 会报
-- "permission denied for sequence xxx_id_seq"，所以必须额外授权序列。
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON expenses TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON subcategories TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON subcategory_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON budgets TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_methods TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON tx_types TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON day_attributes TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON month_attributes TO authenticated;
-- 未登录的 anon 角色给只读（RLS 会挡掉所有行），避免接口探测时报 401
GRANT SELECT ON expenses TO anon;
GRANT SELECT ON categories TO anon;
GRANT SELECT ON subcategories TO anon;
GRANT SELECT ON subcategory_rules TO anon;
GRANT SELECT ON budgets TO anon;
GRANT SELECT ON payment_methods TO anon;
GRANT SELECT ON tx_types TO anon;
GRANT SELECT ON day_attributes TO anon;
GRANT SELECT ON month_attributes TO anon;
-- 节假日表（全局共享）：登录用户可读写（首次播种 + 联网更新需要写入），未登录只读
GRANT SELECT, INSERT, UPDATE, DELETE ON holidays TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON holiday_years TO authenticated;
GRANT SELECT ON holidays TO anon;
GRANT SELECT ON holiday_years TO anon;

ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE subcategories ENABLE ROW LEVEL SECURITY;
ALTER TABLE subcategory_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE tx_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE day_attributes ENABLE ROW LEVEL SECURITY;
ALTER TABLE month_attributes ENABLE ROW LEVEL SECURITY;

-- 每张业务表加 4 条策略：自己增、删、改、查
DROP POLICY IF EXISTS "own_select" ON expenses;
CREATE POLICY "own_select" ON expenses FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON expenses;
CREATE POLICY "own_insert" ON expenses FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON expenses;
CREATE POLICY "own_update" ON expenses FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON expenses;
CREATE POLICY "own_delete" ON expenses FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON categories;
CREATE POLICY "own_select" ON categories FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON categories;
CREATE POLICY "own_insert" ON categories FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON categories;
CREATE POLICY "own_update" ON categories FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON categories;
CREATE POLICY "own_delete" ON categories FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON subcategories;
CREATE POLICY "own_select" ON subcategories FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON subcategories;
CREATE POLICY "own_insert" ON subcategories FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON subcategories;
CREATE POLICY "own_update" ON subcategories FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON subcategories;
CREATE POLICY "own_delete" ON subcategories FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON subcategory_rules;
CREATE POLICY "own_select" ON subcategory_rules FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON subcategory_rules;
CREATE POLICY "own_insert" ON subcategory_rules FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON subcategory_rules;
CREATE POLICY "own_update" ON subcategory_rules FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON subcategory_rules;
CREATE POLICY "own_delete" ON subcategory_rules FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON budgets;
CREATE POLICY "own_select" ON budgets FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON budgets;
CREATE POLICY "own_insert" ON budgets FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON budgets;
CREATE POLICY "own_update" ON budgets FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON budgets;
CREATE POLICY "own_delete" ON budgets FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON payment_methods;
CREATE POLICY "own_select" ON payment_methods FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON payment_methods;
CREATE POLICY "own_insert" ON payment_methods FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON payment_methods;
CREATE POLICY "own_update" ON payment_methods FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON payment_methods;
CREATE POLICY "own_delete" ON payment_methods FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON tx_types;
CREATE POLICY "own_select" ON tx_types FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON tx_types;
CREATE POLICY "own_insert" ON tx_types FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON tx_types;
CREATE POLICY "own_update" ON tx_types FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON tx_types;
CREATE POLICY "own_delete" ON tx_types FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON day_attributes;
CREATE POLICY "own_select" ON day_attributes FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON day_attributes;
CREATE POLICY "own_insert" ON day_attributes FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON day_attributes;
CREATE POLICY "own_update" ON day_attributes FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON day_attributes;
CREATE POLICY "own_delete" ON day_attributes FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "own_select" ON month_attributes;
CREATE POLICY "own_select" ON month_attributes FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_insert" ON month_attributes;
CREATE POLICY "own_insert" ON month_attributes FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_update" ON month_attributes;
CREATE POLICY "own_update" ON month_attributes FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own_delete" ON month_attributes;
CREATE POLICY "own_delete" ON month_attributes FOR DELETE USING (auth.uid() = user_id);

-- 节假日表（全局共享，不分用户）：已登录用户可读可写。
-- 写入只用于「首次播种内置数据」和「联网更新」，任何登录用户都可执行（数据是共享的，结果一致）。
ALTER TABLE holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE holiday_years ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "holiday_read" ON holidays;
CREATE POLICY "holiday_read" ON holidays FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "holiday_insert" ON holidays;
CREATE POLICY "holiday_insert" ON holidays FOR INSERT TO authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "holiday_update" ON holidays;
CREATE POLICY "holiday_update" ON holidays FOR UPDATE TO authenticated USING (true);
DROP POLICY IF EXISTS "holiday_delete" ON holidays;
CREATE POLICY "holiday_delete" ON holidays FOR DELETE TO authenticated USING (true);
DROP POLICY IF EXISTS "holiday_year_read" ON holiday_years;
CREATE POLICY "holiday_year_read" ON holiday_years FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "holiday_year_insert" ON holiday_years;
CREATE POLICY "holiday_year_insert" ON holiday_years FOR INSERT TO authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "holiday_year_update" ON holiday_years;
CREATE POLICY "holiday_year_update" ON holiday_years FOR UPDATE TO authenticated USING (true);

-- 完成。回到对话告诉我"执行完了"，我会验证表结构再进入第 2 步。

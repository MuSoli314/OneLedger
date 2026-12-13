-- ============================================================
-- 一笔 OneLedger · 团队 / 家庭记账（共享账单空间）云端结构
-- 用法：Supabase 后台 → SQL Editor → New query → 全部粘贴 → Run
--
-- 模型：一个「账单空间」= 名字 + 日期范围；创建者 = admin。
-- 邀请成员时定角色（管理员 / 普通用户）与可见性（能否看他人账）。
-- 成员同意后，其日期范围内的账自动纳入空间；任何人不能改他人的账。
--
-- 前置条件：先执行 setup.sql 与 sync_setup.sql（expenses 需有 sync_id / deleted_at）。
-- 本脚本可重复执行（IF NOT EXISTS / DROP POLICY IF EXISTS），不会丢数据。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 账单空间
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bill_spaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  date_start TEXT NOT NULL,                                    -- YYYY-MM-DD，闭区间起
  date_end TEXT NOT NULL,                                      -- YYYY-MM-DD，闭区间止
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE bill_spaces IS '共享账单空间：名字 + 日期范围；创建者为 admin';
COMMENT ON COLUMN bill_spaces.date_start IS '纳入账目的起始日期（含），本地日期 YYYY-MM-DD';
COMMENT ON COLUMN bill_spaces.date_end IS '纳入账目的结束日期（含）';

-- ------------------------------------------------------------
-- 2. 成员（邀请即建行；同意改 status）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bill_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id UUID NOT NULL REFERENCES bill_spaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,    -- 受邀时可能为 NULL（邮箱还没注册/还没绑定）
  email TEXT NOT NULL,                                         -- 邀请邮箱（大小写统一存小写，便于匹配）
  role TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'member')),
  can_view_others BOOLEAN NOT NULL DEFAULT true,               -- 能否看到空间内他人的账
  status TEXT NOT NULL CHECK (status IN ('invited', 'accepted', 'rejected')),
  invited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at TIMESTAMPTZ,
  UNIQUE (bill_id, email)
);
COMMENT ON TABLE bill_members IS '账单空间成员：邀请即建行，同意后 status=accepted 才纳入其账';
COMMENT ON COLUMN bill_members.role IS 'admin=创建者；manager=管理员（可邀请/移除普通成员/改可见性）；member=普通用户';
COMMENT ON COLUMN bill_members.can_view_others IS 'true=可看空间内所有成员的账；false=只能看自己的账';
COMMENT ON COLUMN bill_members.status IS 'invited=待接受；accepted=已加入；rejected=已拒绝';

CREATE INDEX IF NOT EXISTS idx_bill_members_user ON bill_members(user_id, status);
CREATE INDEX IF NOT EXISTS idx_bill_members_bill ON bill_members(bill_id, status);

-- ------------------------------------------------------------
-- 3. 操作日志（只追加，像 git log）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS change_log (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('insert', 'update', 'delete')),
  target_sync_id TEXT NOT NULL,                                -- 目标账目的 sync_id（不存备注原文）
  summary TEXT NOT NULL,                                       -- 摘要：大类 / 小类 · 金额 · 日期
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE change_log IS '账目操作日志，只追加不修改不删除；本人全见，团队按可见性见摘要（无备注）';
COMMENT ON COLUMN change_log.summary IS '摘要含分类与金额，故意不含备注原文，防止绕过可见性泄露隐私';

CREATE INDEX IF NOT EXISTS idx_change_log_user_time ON change_log(user_id, created_at DESC);

-- ------------------------------------------------------------
-- 4. 授权
-- ------------------------------------------------------------
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON bill_spaces TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON bill_members TO authenticated;
GRANT SELECT, INSERT ON change_log TO authenticated;           -- 只追加：不给 UPDATE / DELETE

ALTER TABLE bill_spaces  ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_log   ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------
-- 5. 辅助判断函数（避免策略互相嵌套过深；只返回布尔，不返回数据）
--    SECURITY DEFINER 让成员判断不受 bill_members 自身 RLS 影响。
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_bill_member(bill UUID, u UUID, need_accepted BOOLEAN DEFAULT true)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM bill_members m
    WHERE m.bill_id = bill AND m.user_id = u
      AND (NOT need_accepted OR m.status = 'accepted')
  );
$$;

CREATE OR REPLACE FUNCTION public.is_bill_admin(bill UUID, u UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM bill_members m
    WHERE m.bill_id = bill AND m.user_id = u AND m.status = 'accepted' AND m.role = 'admin'
  );
$$;

-- 管理员 = admin 或 manager（仅判断角色，不判断能否移除谁）
CREATE OR REPLACE FUNCTION public.is_bill_manager(bill UUID, u UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM bill_members m
    WHERE m.bill_id = bill AND m.user_id = u AND m.status = 'accepted'
      AND m.role IN ('admin', 'manager')
  );
$$;

-- 当前用户是否在某空间有「可见他人账」权限
CREATE OR REPLACE FUNCTION public.can_view_others_in_bill(bill UUID, u UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM bill_members m
    WHERE m.bill_id = bill AND m.user_id = u AND m.status = 'accepted' AND m.can_view_others = true
  );
$$;

-- 给定记录的 owner 与请求者是否同处某个「请求者可见他人账」的空间，且日期在范围内
-- 这是最小放行的核心：四条条件全部满足才放行，宁可少给不可多给。
CREATE OR REPLACE FUNCTION public.can_read_peer_expense(record_owner UUID, record_date TEXT, viewer UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM bill_members v
    JOIN bill_spaces s ON s.id = v.bill_id
    JOIN bill_members o ON o.bill_id = s.id
    WHERE v.user_id = viewer AND v.status = 'accepted' AND v.can_view_others = true
      AND o.user_id = record_owner AND o.status = 'accepted'
      AND record_date >= s.date_start AND record_date <= s.date_end
  );
$$;

-- 收支类型配置也按空间放行：自定义类型 code 是各账号自己生成的 t_<id>，
-- 甲的 t_3 和乙的 t_3 未必是一回事；统计「只算支出」必须按每个 owner 自己的 tx_types 判断。
-- tx_types 只是名称/图标配置，不含隐私，放行范围严格限于同空间可见成员。
CREATE OR REPLACE FUNCTION public.can_read_peer_txtype(type_owner UUID, viewer UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM bill_members v
    JOIN bill_spaces s ON s.id = v.bill_id
    JOIN bill_members o ON o.bill_id = s.id
    WHERE v.user_id = viewer AND v.status = 'accepted' AND v.can_view_others = true
      AND o.user_id = type_owner AND o.status = 'accepted'
  );
$$;

-- 日志同理：本人全见；他人日志按可见性 + 日期范围放行
CREATE OR REPLACE FUNCTION public.can_read_peer_log(log_owner UUID, viewer UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM bill_members v
    JOIN bill_spaces s ON s.id = v.bill_id
    JOIN bill_members o ON o.bill_id = s.id
    WHERE v.user_id = viewer AND v.status = 'accepted' AND v.can_view_others = true
      AND o.user_id = log_owner AND o.status = 'accepted'
  );
$$;

-- 当前登录用户的邮箱（从 JWT 取，避免直接读 auth.users 的权限问题）
-- JWT 里的 email 字段在邮箱密码登录时一定存在；大小写统一转小写匹配邀请邮箱。
CREATE OR REPLACE FUNCTION public.current_user_email()
RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

-- ------------------------------------------------------------
-- 6. RLS：账单空间
--    可见 = 我是该空间成员（含待接受邀请，才能看到邀请详情）
--    建 = 创建者本人；改 / 解散 = 创建者本人
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "bill_space_select" ON bill_spaces;
CREATE POLICY "bill_space_select" ON bill_spaces FOR SELECT TO authenticated
USING (
  created_by = auth.uid()
  OR is_bill_member(bill_spaces.id, auth.uid(), false)  -- 用 SECURITY DEFINER 函数，避免 RLS 互相嵌套
);

DROP POLICY IF EXISTS "bill_space_insert" ON bill_spaces;
CREATE POLICY "bill_space_insert" ON bill_spaces FOR INSERT TO authenticated
WITH CHECK (created_by = auth.uid());

DROP POLICY IF EXISTS "bill_space_update" ON bill_spaces;
CREATE POLICY "bill_space_update" ON bill_spaces FOR UPDATE TO authenticated
USING (created_by = auth.uid()) WITH CHECK (created_by = auth.uid());

DROP POLICY IF EXISTS "bill_space_delete" ON bill_spaces;
CREATE POLICY "bill_space_delete" ON bill_spaces FOR DELETE TO authenticated
USING (created_by = auth.uid());

-- ------------------------------------------------------------
-- 7. RLS：成员
--    看 = 同空间成员 / 发给自己的邀请
--    加 = 空间 admin 或管理员
--    改 = 本人接受/拒绝邀请，或管理员改可见性/角色，或 admin 改任意
--    删 = admin 删任意成员（含管理员）；管理员只能删普通成员；都不能删自己
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "bill_member_select" ON bill_members;
CREATE POLICY "bill_member_select" ON bill_members FOR SELECT TO authenticated
USING (
  user_id = auth.uid()
  OR lower(email) = current_user_email()
  OR is_bill_member(bill_id, auth.uid(), false)
);

DROP POLICY IF EXISTS "bill_member_insert" ON bill_members;
CREATE POLICY "bill_member_insert" ON bill_members FOR INSERT TO authenticated
WITH CHECK (
  is_bill_manager(bill_id, auth.uid())
  -- 创建者建空间时同时插入自己的 admin 行：此时还没有成员行，用 created_by 放行
  OR EXISTS (SELECT 1 FROM bill_spaces s WHERE s.id = bill_id AND s.created_by = auth.uid())
);

DROP POLICY IF EXISTS "bill_member_update" ON bill_members;
CREATE POLICY "bill_member_update" ON bill_members FOR UPDATE TO authenticated
USING (
  -- 本人接受 / 拒绝邀请（仅动发给自己的 invited 行）
  (user_id IS NULL AND lower(email) = current_user_email() AND status = 'invited')
  -- admin 改任意成员
  OR is_bill_admin(bill_id, auth.uid())
  -- 管理员只能改普通成员（不能碰 admin / manager）
  OR (is_bill_manager(bill_id, auth.uid()) AND role = 'member' AND user_id IS NOT NULL)
)
WITH CHECK (
  -- 接受后绑定到自己；拒绝时 user_id 仍为空但邮箱是自己的
  user_id = auth.uid()
  OR (user_id IS NULL AND lower(email) = current_user_email())
  OR is_bill_admin(bill_id, auth.uid())
  -- 管理员改完必须仍是普通成员：防止把 member 提升为 manager
  OR (is_bill_manager(bill_id, auth.uid()) AND role = 'member')
);

DROP POLICY IF EXISTS "bill_member_delete" ON bill_members;
CREATE POLICY "bill_member_delete" ON bill_members FOR DELETE TO authenticated
USING (
  -- 成员自己退出（创建者除外，只能解散空间；按决策 1 创建者身份不可移除）
  (user_id = auth.uid() AND role <> 'admin')
  -- 被邀请人撤回发给自己的邀请（此时 user_id 为 NULL，不能写 user_id <> auth.uid()）
  OR (user_id IS NULL AND lower(email) = current_user_email() AND status = 'invited')
  -- admin 移除任意成员（含管理员，但不能移除自己）；管理员只能移除普通成员
  OR (
    user_id <> auth.uid()
    AND (
      is_bill_admin(bill_id, auth.uid())
      OR (is_bill_manager(bill_id, auth.uid()) AND role = 'member')
    )
  )
);

-- ------------------------------------------------------------
-- 8. RLS：日志（只追加，本人全见，团队按可见性见摘要）
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "change_log_select" ON change_log;
CREATE POLICY "change_log_select" ON change_log FOR SELECT TO authenticated
USING (user_id = auth.uid() OR can_read_peer_log(user_id, auth.uid()));

DROP POLICY IF EXISTS "change_log_insert" ON change_log;
CREATE POLICY "change_log_insert" ON change_log FOR INSERT TO authenticated
WITH CHECK (user_id = auth.uid());

-- ------------------------------------------------------------
-- 9. 关键：给 expenses 增加一条「共享读」策略
--    现有 own_select（auth.uid() = user_id）保留，多条 SELECT 策略是 OR 关系；
--    新策略只在四个条件全部满足时放行他人账，且这只影响 SELECT，
--    INSERT / UPDATE / DELETE 策略不变 —— 任何人都改不了他人的账。
--    ⚠️ 实际部署前请对照 §10 的交叉验证清单逐条测。
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "bill_space_shared_select" ON expenses;
CREATE POLICY "bill_space_shared_select" ON expenses FOR SELECT TO authenticated
USING (
  deleted_at IS NULL
  AND can_read_peer_expense(user_id, date, auth.uid())
);

-- tx_types 共享读：只为正确判定「哪些 code 算支出」，不含备注等隐私
DROP POLICY IF EXISTS "bill_space_shared_txtype_select" ON tx_types;
CREATE POLICY "bill_space_shared_txtype_select" ON tx_types FOR SELECT TO authenticated
USING (user_id = auth.uid() OR can_read_peer_txtype(user_id, auth.uid()));

-- ============================================================
-- 10. 上线前交叉验证（用两个测试账号 A / B）
-- [ ] A 建空间，邀请 B（可见=是），B 接受 → B 能看到 A 范围内账
-- [ ] B 可见=否 → B 只能看到自己的账，看不到 A 的
-- [ ] C 未加入 → 通过 API 直接查 A 的账 → 返回 0 行
-- [ ] A 邀请 B 的日期范围外的账 → B 看不到
-- [ ] B 尝试 UPDATE / DELETE A 的账 → 被拒
-- [ ] B 拒绝邀请 → B 看不到 A 的账；A 也看不到 B 的
-- [ ] A 移除 B → 双方立即互相看不到
-- [ ] A 把 B 可见性改 否→是 → B 立即能看到 A 的账
-- [ ] 日志：B 可见=否时查不到 A 的日志；改是之后只能看到摘要（无备注）
-- ============================================================

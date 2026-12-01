-- ============================================================
-- 修复：给已登录用户授权自增主键的序列
-- 问题现象：登录后在应用里记一笔账，报错
--   "permission denied for sequence expenses_id_seq"
-- 原因：BIGSERIAL 自增主键依赖数据库序列，之前只授权了表，
--       没授权序列，导致所有带自增 ID 的表都无法插入新行。
-- 用法：Supabase 后台 → SQL Editor → New query → 全部粘贴 → Run
-- 安全性：只授予序列的 USAGE / SELECT，配合 RLS 行级安全，
--         用户依然只能读写自己的数据，不会越权。
-- 可重复执行，重复跑不会有副作用。
-- ============================================================

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

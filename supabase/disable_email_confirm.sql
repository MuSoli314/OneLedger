-- ============================================================
-- 临时：关闭邮箱验证（方便本地端到端验证）
-- 用法：Supabase 后台 → SQL Editor → New query → 全部粘贴 → Run
-- 效果：新用户注册后自动视为「邮箱已确认」，注册完可立即登录，不用去邮箱点链接。
-- 安全性：这只是把「点邮件确认」这一步自动化，登录仍需要正确密码，
--         数据仍受行级安全 RLS 保护。验证完成后可执行文末语句恢复。
-- ============================================================

-- 1. 创建一个函数：新用户注册时自动把 email_confirmed_at 填上（= 已确认）
CREATE OR REPLACE FUNCTION public.auto_confirm_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE auth.users
  SET email_confirmed_at = now()
  WHERE id = NEW.id AND email_confirmed_at IS NULL;
  RETURN NEW;
END;
$$;

-- 2. 建触发器：每次有新用户在 auth.users 里创建时自动执行上面的函数
DROP TRIGGER IF EXISTS on_user_auto_confirm ON auth.users;
CREATE TRIGGER on_user_auto_confirm
AFTER INSERT ON auth.users
FOR EACH ROW
EXECUTE FUNCTION public.auto_confirm_new_user();

-- 3. 把之前已注册但还没确认的账号也一并确认（含之前那个 e2e 测试账号）
UPDATE auth.users
SET email_confirmed_at = now()
WHERE email_confirmed_at IS NULL;

-- ============================================================
-- 验证完成后，想恢复「必须去邮箱点确认」的话，执行下面两句：
--
--   DROP TRIGGER IF EXISTS on_user_auto_confirm ON auth.users;
--   DROP FUNCTION IF EXISTS public.auto_confirm_new_user();
--
-- 注意：已经确认过的账号不会因为删掉触发器而变回未确认。
-- ============================================================

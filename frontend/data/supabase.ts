import { createClient } from '@supabase/supabase-js'

// Supabase 连接配置
// 这两个值是「公开钥匙」（publishable key / anon key），设计上就是给前端用的，
// 放在代码里是安全的——真正的数据保护靠数据库的行级安全规则（RLS）：
// 每个用户只能读写自己的数据，别人拿到这两个值也看不到你的账。
// ⚠️ 千万不要把 service_role key（管理员钥匙）写进这里。
const SUPABASE_URL = 'https://lqlypayeqfjxphgvtsee.supabase.co'
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_dMd8dKKECpoUyp5OiR8B4w_Hu4dPlJy'

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true, // 记住登录状态（网页版存浏览器、桌面版存 Tauri 窗口），下次打开免登录
    autoRefreshToken: true, // 登录过期前自动续期
    detectSessionInUrl: false, // 用邮箱+密码登录，不需要从网址里读取回调
  },
})

import { createContext, useContext, useEffect, useState, useCallback } from 'react'
import type { User } from '@supabase/supabase-js'
import { supabase } from '../data/supabase'
import { resetCache } from '../data/database'
import { syncNow } from '../data/sync'

interface AuthContextValue {
  user: User | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<{ error: string | null }>
  signUp: (email: string, password: string) => Promise<{ error: string | null; needConfirm: boolean }>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue>(null!)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    // 当前账号 id：任何变化都意味着换了人，必须清掉上一个账号残留的数据
    let lastUserId: string | null = null

    const applySession = (user: User | null) => {
      const id = user?.id ?? null
      if (id !== lastUserId) {
        // 账号切换 / 退出登录：清本地库连接 + 内存缓存 + 云端身份缓存
        if (lastUserId !== null || id === null) resetCache()
        lastUserId = id
        // 新登录的账号静默同步一次：云端账自动回到本地，避免看起来「账没了」。
        // 不阻塞界面，失败只写日志（例如云端还没启用同步结构）。
        if (id) {
          void syncNow().then((result) => {
            if (!result.ok) console.info('[OneLedger] 自动同步暂未完成：', result.message)
          }).catch((err) => console.info('[OneLedger] 自动同步暂不可用：', err))
        }
      }
      setUser(user)
      setLoading(false)
    }

    // 首次进入：读取已保存的登录状态
    supabase.auth.getSession().then(({ data }) => {
      applySession(data.session?.user ?? null)
    })
    // 登录状态变化（登录 / 退出 / token 刷新 / 切账号）时同步
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      applySession(session?.user ?? null)
    })
    return () => subscription.unsubscribe()
  }, [])

  const signIn = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    return { error: error ? friendlyError(error.message) : null }
  }, [])

  const signUp = useCallback(async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signUp({ email, password })
    if (error) return { error: friendlyError(error.message), needConfirm: false }
    // 开了邮箱验证时，注册成功但还没有 session，需要去邮箱点确认链接
    const needConfirm = !data.session
    return { error: null, needConfirm }
  }, [])

  const signOut = useCallback(async () => {
    resetCache()
    await supabase.auth.signOut()
  }, [])

  return (
    <AuthContext.Provider value={{ user, loading, signIn, signUp, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

/** 把 Supabase 的英文报错转成中文提示 */
function friendlyError(message: string): string {
  if (/invalid login credentials/i.test(message)) return '邮箱或密码不正确'
  if (/email not confirmed/i.test(message)) return '邮箱还没验证，请先去邮箱点确认链接'
  if (/user already registered/i.test(message)) return '这个邮箱已经注册过了，请直接登录'
  if (/password should be at least/i.test(message)) return '密码太短，至少 6 位'
  if (/unable to validate email/i.test(message)) return '邮箱格式不正确'
  if (/rate limit|too many requests/i.test(message)) return '操作太频繁，请稍后再试'
  if (/fetch|network|failed to fetch/i.test(message)) return '连不上服务器，请检查网络后重试'
  return message
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

import { useState, type FormEvent } from 'react'
import { useAuth } from '../contexts/AuthContext'

/** 登录 / 注册页：未登录时显示，占据整个窗口 */
export default function LoginPage() {
  const { signIn, signUp } = useAuth()
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const isLogin = mode === 'login'

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setNotice('')
    if (!email.trim() || !password) {
      setError('请填写邮箱和密码')
      return
    }
    setBusy(true)
    try {
      if (isLogin) {
        const { error } = await signIn(email.trim(), password)
        if (error) setError(error)
      } else {
        const { error, needConfirm } = await signUp(email.trim(), password)
        if (error) {
          setError(error)
        } else if (needConfirm) {
          setNotice('注册成功！请去邮箱点击确认链接，然后回来登录。')
          setMode('login')
        } else {
          setNotice('注册成功，已自动登录。')
        }
      }
    } finally {
      setBusy(false)
    }
  }

  function switchMode() {
    setMode(isLogin ? 'register' : 'login')
    setError('')
    setNotice('')
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
      <div className="w-full max-w-sm">
        {/* 标识 */}
        <div className="text-center mb-8">
          <div className="text-4xl mb-3">📒</div>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight">一笔</h1>
          <p className="text-sm text-slate-500 mt-1">登录后在所有设备看到同一份账本</p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="bg-white rounded-2xl shadow-sm border border-slate-100 p-6 space-y-4"
        >
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">邮箱</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              placeholder="you@example.com"
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-200 text-sm text-slate-800 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">密码</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={isLogin ? 'current-password' : 'new-password'}
              placeholder={isLogin ? '输入密码' : '至少 6 位'}
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-200 text-sm text-slate-800 outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
            />
          </div>

          {error && (
            <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>
          )}
          {notice && (
            <p className="text-sm text-emerald-700 bg-emerald-50 rounded-lg px-3 py-2">{notice}</p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full py-2.5 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary-dark disabled:opacity-50 transition-colors"
          >
            {busy ? '请稍候…' : isLogin ? '登录' : '注册'}
          </button>

          <div className="text-center pt-1">
            <button
              type="button"
              onClick={switchMode}
              className="text-sm text-primary hover:underline"
            >
              {isLogin ? '还没有账号？注册一个' : '已有账号？去登录'}
            </button>
          </div>
        </form>

        <p className="text-center text-xs text-slate-400 mt-6 leading-relaxed">
          账本保存在云端，换设备、清浏览器缓存都不会丢。
          <br />
          密码只用于登录，我们无法查看。
        </p>
      </div>
    </div>
  )
}

import { useEffect } from 'react'
import { Outlet, NavLink } from 'react-router-dom'
import { ensureHolidayData } from '../data/database'
import { HOLIDAY_DATA_UPDATED_EVENT } from './HolidayStatusLine'
import { useAuth } from '../contexts/AuthContext'
import SyncButton from './SyncButton'

export default function Layout() {
  const { user, signOut } = useAuth()
  // 启动时检查一次节假日数据：静默进行、失败不影响任何功能；同一年 24 小时内最多联网一次。
  // App 开着时不做后台定时（桌面版不常驻），下次启动再查。
  useEffect(() => {
    let alive = true
    ensureHolidayData()
      .then(() => {
        if (alive) window.dispatchEvent(new Event(HOLIDAY_DATA_UPDATED_EVENT))
      })
      .catch(() => { /* 静默：联网失败不打扰用户 */ })
    return () => {
      alive = false
    }
  }, [])

  return (
    <div className="flex flex-col min-h-screen">
      {/* 顶部导航 */}
      <header className="sticky top-0 z-30 bg-white/80 backdrop-blur-lg border-b border-slate-100">
        <div className="max-w-[1280px] mx-auto px-4 h-16 flex items-center justify-between">
          <h1 className="text-lg font-bold text-slate-800 tracking-tight">
            📒 一笔
          </h1>
          <nav className="flex items-center gap-1 bg-slate-100 rounded-lg p-0.5">
            <NavLink
              to="/stats"
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-800 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`
              }
            >
              统计
            </NavLink>
            <NavLink
              to="/"
              end
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-800 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`
              }
            >
              记账
            </NavLink>
            <NavLink
              to="/categories"
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-800 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`
              }
            >
              分类
            </NavLink>
            <NavLink
              to="/spaces"
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-800 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`
              }
            >
              账单空间
            </NavLink>
            <NavLink
              to="/settings"
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-white text-slate-800 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`
              }
            >
              设置
            </NavLink>
          </nav>

          {/* 同步 + 当前账号 + 退出 */}
          <div className="flex items-center gap-2">
            <SyncButton />
            <span className="hidden sm:block text-xs text-slate-400 max-w-[160px] truncate" title={user?.email}>
              {user?.email}
            </span>
            <button
              onClick={() => signOut()}
              title="退出登录"
              className="text-xs text-slate-500 hover:text-slate-800 px-2 py-1 rounded-md hover:bg-slate-100 transition-colors"
            >
              退出
            </button>
          </div>
        </div>
      </header>

      {/* 页面内容 */}
      <main className="flex-1 max-w-[1280px] mx-auto w-full px-6 py-6 pb-24">
        <Outlet />
      </main>
    </div>
  )
}

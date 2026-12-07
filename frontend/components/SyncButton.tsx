import { useState } from 'react'
import { syncNow, type SyncResult } from '../data/sync'
import { getMeta } from '../data/localDb'

/**
 * 手动同步按钮（离线优先架构）。
 * 日常记账读写全走本地 SQLite，只有点这个按钮才会和云端推拉。
 * 显示上次同步时间 + 同步结果提示，方便测试和观察。
 */
export default function SyncButton() {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<SyncResult | null>(null)
  const [lastSync, setLastSync] = useState<string | null>(null)

  const handleSync = async () => {
    if (busy) return
    setBusy(true)
    setResult(null)
    try {
      const r = await syncNow()
      setResult(r)
      if (r.ok) {
        const t = await getMeta('last_sync_at')
        setLastSync(t)
      }
    } catch (err) {
      setResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        pushed: 0,
        pulled: 0,
      })
    } finally {
      setBusy(false)
    }
  }

  // 上次同步时间显示成「MM-DD HH:mm」本地时间
  const lastLabel = lastSync
    ? new Date(lastSync).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      })
    : '从未同步'

  return (
    <div className="relative">
      <button
        onClick={handleSync}
        disabled={busy}
        title={`本地优先记账，点此手动同步。上次同步：${lastLabel}`}
        className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-md border border-slate-200 text-slate-600 hover:border-emerald-300 hover:text-emerald-700 hover:bg-emerald-50 transition-colors disabled:opacity-50"
      >
        <span className={busy ? 'inline-block animate-spin' : ''}>{busy ? '⟳' : '⇅'}</span>
        <span className="hidden sm:inline">{busy ? '同步中' : '同步'}</span>
      </button>

      {/* 同步结果提示（气泡，几秒后不自动消失，点按钮再触发可关） */}
      {result && (
        <div
          className={`absolute right-0 top-full mt-2 z-50 w-72 rounded-lg border shadow-lg p-3 text-xs leading-relaxed ${
            result.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <span>{result.message}</span>
            <button
              onClick={() => setResult(null)}
              className="shrink-0 text-current opacity-60 hover:opacity-100"
              title="关闭"
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

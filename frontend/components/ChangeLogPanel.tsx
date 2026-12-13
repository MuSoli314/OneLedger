// 操作日志面板（记账页个人日志 / 账单空间团队日志共用）
// 受控分页：只渲染当前页数据（rows）+ 总数（total），翻页由父组件重新请求云端。
// 日志摘要不含备注原文，防止绕过可见性泄露隐私（数据层已保证）。
import { useState } from 'react'
import type { ChangeLogEntry } from '../data/types'

const ACTION_LABEL: Record<string, string> = {
  insert: '新增', update: '修改', delete: '删除',
}
const ACTION_COLOR: Record<string, string> = {
  insert: 'bg-emerald-50 text-emerald-700',
  update: 'bg-blue-50 text-blue-700',
  delete: 'bg-red-50 text-red-600',
}

interface Props {
  /** 当前页日志（数据层已按服务端分页取好，组件不再切片） */
  logs: ChangeLogEntry[]
  /** 满足条件的日志总数（RLS 过滤后），用于算页数 */
  total: number
  /** 当前页码，从 1 开始 */
  page: number
  /** 翻页回调：传入目标页码，由父组件重新请求云端 */
  onPageChange: (page: number) => void
  /** 每页条数，默认 10 */
  pageSize?: number
  /** 翻页加载中（父组件请求期间显示提示，避免点了没反应） */
  loading?: boolean
  /** 标题（左侧徽章文案），默认「操作日志」 */
  title?: string
  /** 徽章配色 tailwind 类，默认 slate（记账页用个人色，空间页可覆盖） */
  badgeClass?: string
  /** 空态文案 */
  emptyText?: string
  /**
   * 操作人显示名映射（userId -> 名字）。提供时在每条日志前显示是谁操作的。
   * 个人日志页都是自己的操作，不传；账单空间页传成员映射。
   */
  actorNames?: Record<string, string>
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

// 页码窗口：固定 3 个数字，当前页居中；开头 / 结尾页补齐 3 个（当前页会落到边上，不越界）
function buildPageItems(current: number, total: number): number[] {
  if (total <= 3) return Array.from({ length: total }, (_, i) => i + 1)
  if (current <= 2) return [1, 2, 3]
  if (current >= total - 1) return [total - 2, total - 1, total]
  return [current - 1, current, current + 1]
}

export default function ChangeLogPanel({
  logs, total, page, onPageChange, pageSize = 10, loading = false,
  title = '操作日志', badgeClass = 'text-slate-600 bg-slate-100',
  emptyText = '还没有操作记录', actorNames,
}: Props) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const currentPage = Math.min(Math.max(1, page), totalPages)
  const [jumpTo, setJumpTo] = useState('')

  // 统一跳转入口：夹到有效页码、清空跳页框；点当前页 / 加载中不请求
  const goTo = (target: number) => {
    setJumpTo('')
    const p = Math.min(totalPages, Math.max(1, target))
    if (p !== currentPage && !loading) onPageChange(p)
  }
  const submitJump = () => {
    if (jumpTo.trim() === '') return
    const n = Number(jumpTo)
    if (!Number.isInteger(n)) return
    goTo(n)
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-5">
      <div className="flex items-center justify-between mb-3">
        <span className={`inline-flex items-center gap-1 text-sm font-medium rounded-full px-2.5 py-1 ${badgeClass}`}>
          📜 {title}
        </span>
        {total > 0 && <span className="text-xs text-slate-400">共 {total} 条</span>}
      </div>
      {logs.length === 0 ? (
        <div className="text-center py-6 text-slate-400 text-sm">{emptyText}</div>
      ) : (
        <div className={`divide-y divide-slate-100 transition-opacity ${loading ? 'opacity-50' : ''}`}>
          {logs.map((log) => (
            <div key={log.id} className="py-2.5 flex items-start gap-2.5">
              <span className={`mt-0.5 text-[11px] px-1.5 py-0.5 rounded shrink-0 ${ACTION_COLOR[log.action] ?? 'bg-slate-100 text-slate-600'}`}>
                {ACTION_LABEL[log.action] ?? log.action}
              </span>
              <div className="flex-1 min-w-0 text-sm text-slate-700 leading-snug" title={log.summary}>
                {actorNames && (
                  <span
                    className="inline-block mr-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[11px] font-medium align-baseline"
                    title="操作人"
                  >
                    {actorNames[log.user_id] ?? '已移除成员'}
                  </span>
                )}
                {log.summary}
              </div>
              <div className="text-[11px] text-slate-400 shrink-0 whitespace-nowrap pt-0.5">{formatTime(log.created_at)}</div>
            </div>
          ))}
        </div>
      )}
      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-3 border-t border-slate-100">
          <span className="text-xs text-slate-400">
            第 {currentPage} / {totalPages} 页 · 共 {total} 条
            {loading && ' · 加载中…'}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1">
              <button type="button" title="首页" disabled={currentPage <= 1 || loading} onClick={() => goTo(1)}
                className="min-w-[26px] h-7 px-1 text-xs rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">«</button>
              <button type="button" title="往前 5 页" disabled={currentPage <= 1 || loading} onClick={() => goTo(currentPage - 5)}
                className="min-w-[26px] h-7 px-1 text-xs rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">‹</button>
              {buildPageItems(currentPage, totalPages).map((item) => (
                <button key={item} type="button" title={`第 ${item} 页`} disabled={loading} onClick={() => goTo(item)}
                  className={`min-w-[26px] h-7 px-1 text-xs rounded-md border transition-colors ${
                    item === currentPage
                      ? 'bg-slate-800 text-white border-slate-800'
                      : 'border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed'
                  }`}>
                  {item}
                </button>
              ))}
              <button type="button" title="往后 5 页" disabled={currentPage >= totalPages || loading} onClick={() => goTo(currentPage + 5)}
                className="min-w-[26px] h-7 px-1 text-xs rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">›</button>
              <button type="button" title="末页" disabled={currentPage >= totalPages || loading} onClick={() => goTo(totalPages)}
                className="min-w-[26px] h-7 px-1 text-xs rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">»</button>
            </div>
            <div className="flex items-center gap-1 text-xs text-slate-400">
              <span>跳至</span>
              <input
                type="number"
                min={1}
                max={totalPages}
                value={jumpTo}
                disabled={loading}
                onChange={(e) => setJumpTo(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') submitJump() }}
                className="w-12 h-7 px-1 text-center text-xs rounded-md border border-slate-200 text-slate-600 focus:outline-none focus:border-slate-400 disabled:opacity-40"
                aria-label="跳转到页码"
                title="输入页码后按回车跳转"
              />
              <span>页</span>
              <button type="button" title="跳转到输入页" disabled={loading || jumpTo.trim() === ''} onClick={submitJump}
                className="px-2 h-7 text-xs rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">跳</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

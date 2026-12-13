// 账单空间详情：复用记账页的三块 UI（记账列表 / 分类排行 / 操作日志）
// 数据全部来自云端，按可见性由 RLS 放行；账目只读，不能改他人的账。
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BillSpace, ChangeLogEntry, Expense, SpaceExpense, TxTypeConfig } from '../data/types'
import { CHANGE_LOG_PAGE_SIZE, expenseCodesByOwner, listChangeLog, listMembers, listSpaceExpenses } from '../data/billSpaces'
import { aggregateSpaceStats, filterExpenses, formatMoney } from '../data/spaceStats'
import ExpenseList from './ExpenseList'
import StatsPanel from './StatsPanel'
import ChangeLogPanel from './ChangeLogPanel'

/** 只读模式下 ExpenseList 用不到的写回调（组件内部所有写入口已由 readOnly 隐藏） */
const noop = () => {}
const noopAsync = async () => {}

export default function SpaceDataView({ space }: { space: BillSpace }) {
  const [expenses, setExpenses] = useState<SpaceExpense[]>([])
  const [codes, setCodes] = useState<Map<string, Set<string>>>(new Map())
  const [logs, setLogs] = useState<ChangeLogEntry[]>([])
  const [logTotal, setLogTotal] = useState(0)
  const [logPage, setLogPage] = useState(1)
  const [logLoading, setLogLoading] = useState(false)
  const [members, setMembers] = useState<{ user_id: string | null; email: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    Promise.all([
      listSpaceExpenses(space),
      expenseCodesByOwner(space.id),
      listMembers(space.id),
    ]).then(([ex, cd, mb]) => {
      if (!alive) return
      setExpenses(ex)
      setCodes(cd)
      setMembers(mb)
    }).catch((err) => {
      if (alive) setError(err instanceof Error ? err.message : '加载空间数据失败')
    }).finally(() => {
      if (alive) setLoading(false)
    })
    return () => { alive = false }
  }, [space])

  // 日志服务端分页：翻页只取当前页；切换空间时回到第 1 页
  const loadLogs = useCallback(async (page: number) => {
    setLogLoading(true)
    try {
      const res = await listChangeLog(space.id, page, CHANGE_LOG_PAGE_SIZE)
      setLogs(res.rows)
      setLogTotal(res.total)
      setLogPage(page)
    } catch (err) {
      console.warn('[OneLedger] 空间日志加载失败:', err)
    } finally {
      setLogLoading(false)
    }
  }, [space.id])

  useEffect(() => { void loadLogs(1) }, [loadLogs])

  // 只算支出：每条账按「它所属 owner」的支出 code 判定，避免跨账号自定义 code 撞车
  const expenseRows = useMemo(() => filterExpenses(expenses, codes), [expenses, codes])
  const stats = useMemo(() => aggregateSpaceStats(expenseRows), [expenseRows])

  // 空间账的收支类型映射：filterExpenses 后剩下的都是支出，
  // 把所有出现过的 code 统一标记为支出即可让列表的小计 / 类型显示口径正确。
  const txTypeByCode = useMemo(() => {
    const map = new Map<string, TxTypeConfig>()
    const all = new Set<string>()
    for (const set of codes.values()) for (const c of set) all.add(c)
    for (const code of all) {
      map.set(code, { id: 0, code, name: '支出', icon: '💸', category: 'expense' })
    }
    return map
  }, [codes])

  // 日志里的 user_id 映射成成员名（邮箱 @ 前部分，直观且不改表结构）
  const actorNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const m of members) {
      if (m.user_id) map[m.user_id] = m.email.split('@')[0] || m.email
    }
    return map
  }, [members])

  if (loading) return <div className="px-4 py-10 text-center text-sm text-slate-400">加载空间数据…</div>
  if (error) return <div className="px-4 py-6 text-sm text-red-600 bg-red-50 rounded-lg">{error}</div>

  return (
    <div className="space-y-4">
      {/* 提示：本地优先架构下要先同步 */}
      <div className="text-xs text-slate-500 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
        💡 账目从云端读取且只读。你自己新记的账，需要先点右上角「同步」推上云，其他成员才看得到。
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-start">
        {/* ===== 左栏（3/5）：概览卡 + 记账列表 ===== */}
        <div className="lg:col-span-3 space-y-6">
          {/* 蓝色概览卡：总支出 / 支出笔数 / 日期范围 */}
          <div className="bg-gradient-to-br from-primary to-primary-dark rounded-2xl p-5 text-white shadow-lg shadow-primary/20">
            <div className="flex items-center gap-1.5 mb-3">
              <span className="inline-flex items-center gap-1 text-sm font-semibold text-primary bg-white rounded-full px-2.5 py-1 shadow-sm">💰 空间概览</span>
              <span className="text-xs text-white/70">{space.date_start.replace(/-/g, '/')} 至 {space.date_end.replace(/-/g, '/')}</span>
            </div>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-1 whitespace-nowrap">
                <span className="opacity-80">支出</span>
                <span className="font-bold tabular-nums">{formatMoney(stats.total)}</span>
                <span className="text-xs opacity-70">{stats.count}笔</span>
              </div>
              <div className="flex items-center gap-1 whitespace-nowrap">
                <span className="opacity-80">成员账目</span>
                <span className="font-semibold tabular-nums">{expenses.length}笔</span>
              </div>
            </div>
          </div>

          {/* 记账列表标题（与记账页同款；只读，无搜索 / 金额筛选 / 快捷添加） */}
          <div className="space-y-4">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-700 bg-emerald-100/90 rounded-full px-2.5 h-9 shrink-0">📝 记账列表</span>
              <span className="text-xs text-slate-400">共 {expenseRows.length} 条支出记录（收入 / 不计不显示，与记账页统计口径一致）</span>
            </div>
            <ExpenseList
              expenses={expenseRows as Expense[]}
              readOnly
              txTypeByCodeOverride={txTypeByCode}
              onDelete={noop}
              onUpdate={noopAsync}
              onUpdateFull={noopAsync}
            />
          </div>
        </div>

        {/* ===== 右栏（2/5）：分类排行 + 操作日志 ===== */}
        <div className="lg:col-span-2 space-y-6">
          <StatsPanel
            startDate={space.date_start}
            endDate={space.date_end}
            dataVersion={0}
            selectedCats={new Set<string>()}
            isCatSelected={() => false}
            onToggleCategory={noop}
            onToggleSubCategory={noop}
            onClearFilters={noop}
            paymentFilter=""
            statsOverride={{
              total: stats.total,
              count: stats.count,
              byCategory: stats.byCategory.map((c) => ({
                category_l1: c.category_l1,
                total: c.total,
                count: c.count,
                children: c.children.map((s) => ({ category_l2: s.category_l2, total: s.total, count: s.count })),
              })),
            }}
            readOnly
          />
          <div>
            <ChangeLogPanel
              logs={logs}
              total={logTotal}
              page={logPage}
              onPageChange={(p) => void loadLogs(p)}
              pageSize={CHANGE_LOG_PAGE_SIZE}
              loading={logLoading}
              title="操作日志"
              badgeClass="text-indigo-700 bg-indigo-100/90"
              emptyText="还没有操作记录"
              actorNames={actorNames}
            />
            <p className="mt-1.5 px-1 text-[11px] text-slate-400">
              按可见性展示成员账目的增 / 改 / 删摘要（含操作人），不含备注原文。
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

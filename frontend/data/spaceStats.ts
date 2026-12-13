// 共享账单空间的统计纯函数（不依赖 React / 数据库，可直接验证）
// 口径与应用内一致：只算「支出」类；收入 / 不计不参与；按 owner 各自的 code 判定。
import type { SpaceExpense } from './types'

export interface SpaceCategoryStat {
  category_l1: string
  total: number
  count: number
  children: { category_l2: string; total: number; count: number }[]
}

export interface SpaceStatsResult {
  total: number
  count: number
  byCategory: SpaceCategoryStat[]
  /** 按天小计（升序） */
  byDate: { date: string; total: number; count: number }[]
}

/** 过滤出计入支出的账（按该账 owner 自己的支出 code 集合判定） */
export function filterExpenses(
  rows: SpaceExpense[], codes: Map<string, Set<string>>
): SpaceExpense[] {
  return rows.filter((r) => codes.get(r.owner_id)?.has(r.type) === true)
}

/** 汇总空间统计：总额 / 笔数 / 一级分类排行 / 按天小计 */
export function aggregateSpaceStats(rows: SpaceExpense[]): SpaceStatsResult {
  const l1Map = new Map<string, { total: number; count: number; l2: Map<string, { total: number; count: number }> }>()
  const dateMap = new Map<string, { total: number; count: number }>()
  let total = 0

  for (const r of rows) {
    const amount = Number(r.amount) || 0
    total += amount
    let l1 = l1Map.get(r.category_l1)
    if (!l1) { l1 = { total: 0, count: 0, l2: new Map() }; l1Map.set(r.category_l1, l1) }
    l1.total += amount
    l1.count += 1
    let l2 = l1.l2.get(r.category_l2)
    if (!l2) { l2 = { total: 0, count: 0 }; l1.l2.set(r.category_l2, l2) }
    l2.total += amount
    l2.count += 1
    let day = dateMap.get(r.date)
    if (!day) { day = { total: 0, count: 0 }; dateMap.set(r.date, day) }
    day.total += amount
    day.count += 1
  }

  const byCategory: SpaceCategoryStat[] = Array.from(l1Map.entries())
    .map(([category_l1, v]) => ({
      category_l1,
      total: v.total,
      count: v.count,
      children: Array.from(v.l2.entries())
        .map(([category_l2, d]) => ({ category_l2, total: d.total, count: d.count }))
        .sort((a, b) => b.total - a.total),
    }))
    .sort((a, b) => b.total - a.total)

  const byDate = Array.from(dateMap.entries())
    .map(([date, v]) => ({ date, total: v.total, count: v.count }))
    .sort((a, b) => a.date.localeCompare(b.date))

  return { total: round2(total), count: rows.length, byCategory, byDate }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/** 金额展示：两位小数，人民币符号 */
export function formatMoney(n: number): string {
  return `¥${round2(n).toFixed(2)}`
}

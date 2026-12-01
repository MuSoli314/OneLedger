import type {
  Expense, ExpenseInput, Budget, TrendPoint, CategoryWithChildren, SubCategoryChild,
  TransactionType, DailyTrendPoint, DailyNonDailyPoint, MonthlyStats, PaymentMethodConfig,
  TxTypeConfig, TxCategory, RuleCondition, SubcategoryRule,
} from './types'
import { categories as defaultCategories, DEFAULT_PAYMENT_METHODS, DEFAULT_TX_TYPES, NON_DAILY_DEFAULT_NAMES } from './categories'
import { parseConditions, serializeConditions, matchRulesAmount, splitLocalDate } from './subcategoryRules'
import {
  BUILTIN_FIRST_YEAR,
  collectBuiltinHolidayDays,
  fetchHolidayYear,
  holidayFetchTargets,
  shouldCheckYear,
  type HolidayDay,
} from './holidaySync'
import * as db from './supabaseDb'

// ============================================================
// 一笔 OneLedger · 云端数据层（Supabase）
// 对外函数签名与旧版（本地 SQLite）完全一致，页面组件无需改动。
// 聚合统计原先用 SQLite 的 GROUP BY，PostgREST 不支持，改为拉数据到前端按同样口径计算。
// ============================================================

export const CAT_KEY_SEP = '§'
export const catKey = (l1: string, l2: string) => `${l1}${CAT_KEY_SEP}${l2}`

// ===== 日期 / 月份属性内存缓存 =====
// 生效规则：某天锁定 = 月已锁 或 该天已锁（月锁优先级高，但两个属性互不修改）。
let lockedMonths = new Set<string>()
let lockedDays = new Set<string>()

export function isDateLocked(date: string): boolean {
  if (!date) return false
  return lockedMonths.has(date.slice(0, 7)) || lockedDays.has(date)
}

export function isMonthLocked(month: string): boolean {
  return lockedMonths.has(month)
}

function assertDateEditable(date: string) {
  if (isDateLocked(date)) {
    throw new Error(`${date} 已锁定，请先解锁后再修改`)
  }
}

// ===== 小类条件规则内存缓存 =====
let subRules = new Map<number, SubcategoryRule[]>()

export function getSubcategoryRules(subId: number): SubcategoryRule[] {
  return subRules.get(subId) ?? []
}

export function getSubcategoryRuleCount(subId: number): number {
  return (subRules.get(subId) ?? []).length
}

export function matchSubcategoryAmount(
  subId: number,
  date: string,
  isWorkdayFn: (date: string) => boolean = isWorkday
): number | null {
  return matchRulesAmount(subRules.get(subId) ?? [], date, isWorkdayFn)
}

export function getAllSubcategoryRules(): SubcategoryRule[] {
  const all: SubcategoryRule[] = []
  for (const list of subRules.values()) all.push(...list)
  return all
}

type RuleRow = { id: number; subcategory_id: number; sort_order: number; enabled: number; conditions: string; amount: number }

function rulesFromRows(rows: RuleRow[]): Map<number, SubcategoryRule[]> {
  const map = new Map<number, SubcategoryRule[]>()
  for (const r of rows) {
    const list = map.get(r.subcategory_id) ?? []
    list.push({
      id: r.id,
      subcategory_id: r.subcategory_id,
      sort_order: r.sort_order,
      enabled: r.enabled === 1,
      conditions: parseConditions(r.conditions),
      amount: r.amount || 0,
    })
    map.set(r.subcategory_id, list)
  }
  return map
}

async function reloadSubRules(): Promise<void> {
  const rows = await db.list<RuleRow>('subcategory_rules', {
    columns: 'id, subcategory_id, sort_order, enabled, conditions, amount',
    order: [{ column: 'subcategory_id' }, { column: 'sort_order' }, { column: 'id' }],
  })
  subRules = rulesFromRows(rows)
}

// ===== 节假日数据内存缓存（全局共享表，非用户私有） =====
let holidayDays = new Map<string, { name: string; isOffDay: boolean }>()
let holidayYears = new Map<number, { ready: boolean; source: string; fetchedAt: string | null; lastCheckedAt: string | null }>()

/** 同步判断某天是不是「上班日」（含法定节假日与调休：补班日算上班） */
export function isWorkday(date: string): boolean {
  const special = holidayDays.get(date)
  if (special) return !special.isOffDay
  const { isoWeekday } = splitLocalDate(date)
  return isoWeekday <= 5
}

export function isRestDay(date: string): boolean {
  return !isWorkday(date)
}

export function getHolidayName(date: string): string {
  return holidayDays.get(date)?.name ?? ''
}

export interface HolidayDataStatus {
  currentYear: number
  nextYear: number
  readyYears: number[]
  latestReadyYear: number | null
  currentYearReady: boolean
  nextYearReady: boolean
  specialDayCount: number
}

export function getHolidayDataStatus(now: Date = new Date()): HolidayDataStatus {
  const currentYear = now.getFullYear()
  const readyYears = [...holidayYears.entries()]
    .filter(([, v]) => v.ready)
    .map(([y]) => y)
    .sort((a, b) => a - b)
  return {
    currentYear,
    nextYear: currentYear + 1,
    readyYears,
    latestReadyYear: readyYears.length > 0 ? readyYears[readyYears.length - 1] : null,
    currentYearReady: holidayYears.get(currentYear)?.ready === true,
    nextYearReady: holidayYears.get(currentYear + 1)?.ready === true,
    specialDayCount: holidayDays.size,
  }
}

export async function getHolidayDataStatusAsync(): Promise<HolidayDataStatus> {
  await ensureReady()
  return getHolidayDataStatus()
}

async function loadHolidayCache(): Promise<void> {
  const dayRows = await db.list<{ date: string; name: string; is_off_day: number }>('holidays', {
    columns: 'date, name, is_off_day', global: true,
  })
  const yearRows = await db.list<{ year: number; ready: number; source: string; fetched_at: string | null; last_checked_at: string | null }>('holiday_years', {
    columns: 'year, ready, source, fetched_at, last_checked_at', global: true,
  })
  holidayDays = new Map(dayRows.map((r) => [r.date, { name: r.name || '', isOffDay: r.is_off_day === 1 }]))
  holidayYears = new Map(
    yearRows.map((r) => [
      r.year,
      { ready: r.ready === 1, source: r.source || '', fetchedAt: r.fetched_at, lastCheckedAt: r.last_checked_at },
    ])
  )
}

/** 写入（或覆盖）某一年的数据，并标记该年就绪 */
async function replaceHolidayYear(year: number, days: HolidayDay[], source: string): Promise<void> {
  const now = new Date().toISOString()
  await db.removeWhere('holidays', { eq: { year }, global: true })
  await db.insertMany('holidays', days.map((d) => ({ date: d.date, year: d.year, name: d.name, is_off_day: d.isOffDay ? 1 : 0 })), { global: true })
  const existing = await db.one<{ year: number }>('holiday_years', { columns: 'year', eq: { year }, global: true })
  if (existing) {
    await db.update('holiday_years', { ready: 1, source, fetched_at: now, last_checked_at: now }, { eq: { year }, global: true })
  } else {
    await db.insert('holiday_years', { year, ready: 1, source, fetched_at: now, last_checked_at: now }, { global: true })
  }
}

/** 只记录「今天联网查过了」，不标记就绪（用于 24 小时节流） */
async function markHolidayChecked(year: number): Promise<void> {
  const now = new Date().toISOString()
  const existing = await db.one<{ year: number }>('holiday_years', { columns: 'year', eq: { year }, global: true })
  if (existing) {
    await db.update('holiday_years', { last_checked_at: now }, { eq: { year }, global: true })
  } else {
    await db.insert('holiday_years', { year, ready: 0, source: '', last_checked_at: now }, { global: true })
  }
}

/**
 * 用依赖库内置的节假日数据填充内存缓存（纯本地计算，不写库）。
 * 只填「内存里还没有」的年份——云端已同步过的年份以云端数据为准。
 */
function seedBuiltinIntoMemory(): void {
  const currentYear = new Date().getFullYear()
  const days = collectBuiltinHolidayDays(BUILTIN_FIRST_YEAR, currentYear)
  for (const d of days) {
    if (!holidayDays.has(d.date)) {
      holidayDays.set(d.date, { name: d.name, isOffDay: d.isOffDay })
    }
  }
  // 内置数据覆盖到的年份，若云端没有就绪记录，标记为就绪（纯内存，供界面状态显示与节流判断）
  for (let year = BUILTIN_FIRST_YEAR; year <= currentYear; year++) {
    if (!holidayYears.has(year) && days.some((d) => d.year === year)) {
      holidayYears.set(year, { ready: true, source: 'builtin', fetchedAt: null, lastCheckedAt: null })
    }
  }
}

let holidaySyncRun: Promise<{ checked: number; updated: number }> | null = null

export async function ensureHolidayData(opts: { force?: boolean } = {}): Promise<{ checked: number; updated: number }> {
  const force = opts.force === true
  if (holidaySyncRun) {
    if (!force) return holidaySyncRun
    await holidaySyncRun.catch(() => {})
  }
  holidaySyncRun = runHolidaySync(force).finally(() => {
    holidaySyncRun = null
  })
  return holidaySyncRun
}

async function runHolidaySync(force: boolean): Promise<{ checked: number; updated: number }> {
  try {
    await ensureReady()
    const now = new Date()
    const status = getHolidayDataStatus(now)
    const targets = holidayFetchTargets({
      currentYear: status.currentYear,
      currentMonth: now.getMonth() + 1,
      isReady: (year) => holidayYears.get(year)?.ready === true,
      lastReadyYear: status.latestReadyYear,
    })
    let checked = 0
    let updated = 0
    for (const year of targets) {
      const record = holidayYears.get(year)
      if (!shouldCheckYear(record?.lastCheckedAt ?? null, now.getTime(), force)) continue
      checked++
      const result = await fetchHolidayYear(year)
      if (!result.ok || !result.published) {
        await markHolidayChecked(year)
        continue
      }
      await replaceHolidayYear(year, result.days, 'holiday-cn')
      updated++
    }
    if (checked > 0) {
      await loadHolidayCache()
      seedBuiltinIntoMemory() // 重新补回内置数据（loadHolidayCache 会重置内存）
    }
    return { checked, updated }
  } catch (err) {
    console.error('节假日数据更新失败:', err)
    return { checked: 0, updated: 0 }
  }
}

// ===== 初始化：登录用户的默认数据播种 + 内存缓存加载 =====
let initPromise: Promise<void> | null = null

export async function ensureReady(): Promise<void> {
  if (initPromise) return initPromise
  initPromise = doInit().catch((err) => {
    initPromise = null // 失败后允许重试
    throw err
  })
  return initPromise
}

/** 退出登录时重置所有内存缓存（下次登录重新按新用户加载） */
export function resetCache(): void {
  initPromise = null
  lockedMonths = new Set()
  lockedDays = new Set()
  subRules = new Map()
  holidayDays = new Map()
  holidayYears = new Map()
  db.clearUserIdCache()
}

async function doInit(): Promise<void> {
  const uid = await db.getUserId()

  // 播种默认分类（按用户隔离：每个新用户第一次进入时种一份自己的默认分类）。
  // 云端走网络：大类一次批量插、全部小类再一次批量插，避免几十次串行往返拖慢首启。
  const catCount = await db.count('categories')
  if (catCount === 0) {
    const catRows = await db.insertMany<{ id: number; name: string }>(
      'categories',
      defaultCategories.map((cat, i) => ({ name: cat.name, icon: cat.icon, sort_order: i, is_default: 1 }))
    )
    const catIdByName = new Map(catRows.map((c) => [c.name, c.id]))
    const defaultPay = DEFAULT_PAYMENT_METHODS[0]?.name ?? ''
    const subRows: Record<string, unknown>[] = []
    for (const cat of defaultCategories) {
      const catId = catIdByName.get(cat.name)
      if (catId === undefined) continue
      cat.children.forEach((child, j) => {
        subRows.push({
          category_id: catId,
          name: child.name,
          is_default: child.is_default ? 1 : 0,
          sort_order: j,
          default_payment_method: defaultPay,
          default_is_non_daily: NON_DAILY_DEFAULT_NAMES.has(child.name) ? 1 : 0,
        })
      })
    }
    await db.insertMany('subcategories', subRows)
  }

  // 默认支付方式
  if (await db.count('payment_methods') === 0) {
    await db.insertMany('payment_methods',
      DEFAULT_PAYMENT_METHODS.map((p, i) => ({ name: p.name, icon: p.icon, sort_order: i })))
  }
  // 默认收支类型
  if (await db.count('tx_types') === 0) {
    await db.insertMany('tx_types',
      DEFAULT_TX_TYPES.map((t, i) => ({ code: t.value, name: t.name, icon: t.icon, category: t.category, sort_order: i })))
  }

  // 迁移：给已勾选的默认小类补一条「总是」规则（与老库 v2 迁移语义一致）。
  // 只查已有规则的 subcategory_id，缺规则的批量补，避免逐条往返。
  const defaultSubs = await db.list<{ id: number; default_amount: number }>('subcategories', {
    columns: 'id, default_amount', eq: { is_default: 1 },
  })
  const existingRuleSubs = await db.list<{ subcategory_id: number }>('subcategory_rules', { columns: 'subcategory_id' })
  const covered = new Set(existingRuleSubs.map((r) => r.subcategory_id))
  const rulesToAdd = defaultSubs
    .filter((s) => !covered.has(s.id))
    .map((s) => ({ subcategory_id: s.id, sort_order: 0, enabled: 1, conditions: '[]', amount: s.default_amount || 0 }))
  if (rulesToAdd.length > 0) await db.insertMany('subcategory_rules', rulesToAdd)

  // 加载锁状态与规则到内存
  const lockMonthRows = await db.list<{ month: string }>('month_attributes', { columns: 'month', eq: { is_locked: 1 } })
  const lockDayRows = await db.list<{ date: string }>('day_attributes', { columns: 'date', eq: { is_locked: 1 } })
  lockedMonths = new Set(lockMonthRows.map((r) => r.month))
  lockedDays = new Set(lockDayRows.map((r) => r.date))
  await reloadSubRules()

  // 节假日：联网更新的权威数据存云端共享表（读出来覆盖内存）。
  // 内置节假日用 lunar-javascript 纯本地算，直接灌进内存缓存，不写库——
  // 这样首次登录无需上传几千行，也不依赖节假日表的写权限；云端数据优先。
  await loadHolidayCache()
  seedBuiltinIntoMemory()
  void uid // 已验证登录
}

// ===== 消费记录 =====

type ExpenseRow = Omit<Expense, 'is_non_daily'> & { is_non_daily: number }
const toExpense = (r: ExpenseRow): Expense => ({ ...r, is_non_daily: r.is_non_daily === 1 })

export async function addExpense(input: ExpenseInput): Promise<number> {
  await ensureReady()
  assertDateEditable(input.date)
  const row = await db.insert<{ id: number }>('expenses', {
    amount: input.amount,
    category_l1: input.category_l1,
    category_l2: input.category_l2,
    date: input.date,
    note: input.note,
    payment_method: input.payment_method || '',
    type: input.type || 'expense',
    is_non_daily: input.is_non_daily ? 1 : 0,
  })
  return row.id
}

export async function updateExpense(id: number, input: ExpenseInput): Promise<void> {
  await ensureReady()
  const old = await db.one<{ date: string }>('expenses', { columns: 'date', eq: { id } })
  if (old) assertDateEditable(old.date)
  assertDateEditable(input.date)
  await db.update('expenses', {
    amount: input.amount, category_l1: input.category_l1, category_l2: input.category_l2,
    date: input.date, note: input.note, payment_method: input.payment_method || '',
    type: input.type || 'expense', is_non_daily: input.is_non_daily ? 1 : 0,
  }, { eq: { id } })
}

export async function deleteExpense(id: number): Promise<void> {
  await ensureReady()
  const old = await db.one<{ date: string }>('expenses', { columns: 'date', eq: { id } })
  if (old) assertDateEditable(old.date)
  await db.remove('expenses', { eq: { id } })
}

export async function deleteExpensesByDate(date: string): Promise<void> {
  await ensureReady()
  assertDateEditable(date)
  await db.remove('expenses', { eq: { date } })
}

export async function deleteExpensesByCategory(date: string, category_l1: string): Promise<void> {
  await ensureReady()
  assertDateEditable(date)
  await db.remove('expenses', { eq: { date, category_l1 } })
}

export async function countExpensesByDate(date: string): Promise<number> {
  await ensureReady()
  return db.count('expenses', { eq: { date } })
}

export async function listExpenses(params?: {
  month?: string
  startDate?: string
  endDate?: string
  category_l1?: string
  keyword?: string
  limit?: number
  offset?: number
}): Promise<Expense[]> {
  await ensureReady()
  // month（YYYY-MM）换算成月初~月末范围，全部条件都在后端过滤，分页语义与旧版一致
  const opts: db.QueryOptions = {
    order: [{ column: 'date', ascending: false }, { column: 'id', ascending: true }],
  }
  if (params?.month) {
    opts.gte = { date: `${params.month}-01` }
    const [y, m] = params.month.split('-').map(Number)
    opts.lte = { date: `${y}-${String(m).padStart(2, '0')}-${new Date(y, m, 0).getDate()}` }
  }
  if (params?.startDate) opts.gte = { ...opts.gte, date: params.startDate }
  if (params?.endDate) opts.lte = { ...opts.lte, date: params.endDate }
  if (params?.category_l1) opts.eq = { ...opts.eq, category_l1: params.category_l1 }
  if (params?.keyword) opts.like = { note: `%${params.keyword}%` }
  if (params?.limit !== undefined) {
    opts.limit = params.limit
    opts.offset = params.offset ?? 0
  }
  const rows = await db.list<ExpenseRow>('expenses', opts)
  return rows.map(toExpense)
}

export async function getAllExpenses(): Promise<Expense[]> {
  await ensureReady()
  const rows = await db.list<ExpenseRow>('expenses', {
    order: [{ column: 'date', ascending: false }, { column: 'id', ascending: true }],
  })
  return rows.map(toExpense)
}

// ===== 统计聚合（前端按原 SQLite 口径计算） =====

/** 计入支出的 type code 集合（支出统计只算 expense 类） */
async function expenseCodes(): Promise<Set<string>> {
  const rows = await db.list<{ code: string }>('tx_types', { columns: 'code', eq: { category: 'expense' } })
  return new Set(rows.map((r) => r.code))
}

function inRangeAndExpense(r: ExpenseRow, start: string, end: string, codes: Set<string>, categoryL1?: string): boolean {
  return r.date >= start && r.date <= end && codes.has(r.type) && (!categoryL1 || r.category_l1 === categoryL1)
}

export async function getDailyTotals(startDate: string, endDate: string, categoryL1?: string): Promise<DailyTrendPoint[]> {
  await ensureReady()
  const codes = await expenseCodes()
  const rows = await db.list<ExpenseRow>('expenses', { columns: 'date, amount, category_l1, type', gte: { date: startDate }, lte: { date: endDate } })
  const map = new Map<string, number>()
  for (const r of rows) {
    if (!inRangeAndExpense(r, startDate, endDate, codes, categoryL1)) continue
    map.set(r.date, (map.get(r.date) ?? 0) + r.amount)
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, total]) => ({ date, total }))
}

export async function getDailyTotalsByNonDaily(startDate: string, endDate: string, categoryL1?: string): Promise<DailyNonDailyPoint[]> {
  await ensureReady()
  const codes = await expenseCodes()
  const rows = await db.list<ExpenseRow>('expenses', {
    columns: 'date, amount, category_l1, type, is_non_daily', gte: { date: startDate }, lte: { date: endDate },
  })
  const map = new Map<string, DailyNonDailyPoint>()
  for (const r of rows) {
    if (!inRangeAndExpense(r, startDate, endDate, codes, categoryL1)) continue
    const p = map.get(r.date) ?? { date: r.date, dailyTotal: 0, nonDailyTotal: 0 }
    if (r.is_non_daily === 1) p.nonDailyTotal += r.amount
    else p.dailyTotal += r.amount
    map.set(r.date, p)
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export async function getStatsByRange(startDate: string, endDate: string): Promise<MonthlyStats> {
  await ensureReady()
  const codes = await expenseCodes()
  const rows = await db.list<ExpenseRow>('expenses', {
    columns: 'amount, category_l1, category_l2, type', gte: { date: startDate }, lte: { date: endDate },
  })
  let total = 0
  let count = 0
  const l1Map = new Map<string, { total: number; count: number; children: Map<string, { total: number; count: number }> }>()
  for (const r of rows) {
    if (!codes.has(r.type)) continue
    total += r.amount
    count++
    let l1 = l1Map.get(r.category_l1)
    if (!l1) { l1 = { total: 0, count: 0, children: new Map() }; l1Map.set(r.category_l1, l1) }
    l1.total += r.amount
    l1.count++
    const child = l1.children.get(r.category_l2) ?? { total: 0, count: 0 }
    child.total += r.amount
    child.count++
    l1.children.set(r.category_l2, child)
  }
  const byCategory = [...l1Map.entries()].map(([category_l1, v]) => ({
    category_l1,
    total: v.total,
    count: v.count,
    children: [...v.children.entries()]
      .map(([category_l2, c]) => ({ category_l2, total: c.total, count: c.count }))
      .sort((a, b) => b.total - a.total),
  })).sort((a, b) => b.total - a.total)
  return { total, count, byCategory }
}

export async function getMonths(): Promise<string[]> {
  await ensureReady()
  const rows = await db.list<{ date: string }>('expenses', { columns: 'date' })
  const set = new Set(rows.map((r) => r.date.slice(0, 7)))
  return [...set].sort((a, b) => b.localeCompare(a))
}

export async function getTrendData(months: number = 12, categoryL1?: string): Promise<TrendPoint[]> {
  await ensureReady()
  const n = Math.max(1, Math.floor(months))
  const now = new Date()
  // 起点：当前月往前 n-1 个月的月初（与原 SQL 'start of month' 口径一致）
  const start = new Date(now.getFullYear(), now.getMonth() - (n - 1), 1)
  const startStr = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-01`
  const codes = await expenseCodes()
  const rows = await db.list<ExpenseRow>('expenses', {
    columns: 'date, amount, category_l1, type', gte: { date: startStr },
  })
  const map = new Map<string, number>()
  for (const r of rows) {
    if (!codes.has(r.type)) continue
    if (categoryL1 && r.category_l1 !== categoryL1) continue
    const month = r.date.slice(0, 7)
    map.set(month, (map.get(month) ?? 0) + r.amount)
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, total]) => ({ month, total }))
}

// ===== 预算 =====

export async function getBudget(month: string): Promise<Budget | null> {
  await ensureReady()
  return db.one<Budget>('budgets', { eq: { month } })
}

export async function setBudget(month: string, amount: number): Promise<void> {
  await ensureReady()
  const existing = await db.one<Budget>('budgets', { eq: { month } })
  if (existing) await db.update('budgets', { amount }, { eq: { month } })
  else await db.insert('budgets', { month, amount })
}

export async function deleteBudget(month: string): Promise<void> {
  await ensureReady()
  await db.remove('budgets', { eq: { month } })
}

// ===== 日期 / 月份属性（锁） =====

export async function listLocks(): Promise<{ months: string[]; days: string[] }> {
  await ensureReady()
  return { months: [...lockedMonths], days: [...lockedDays] }
}

export async function setMonthLocked(month: string, locked: boolean): Promise<void> {
  await ensureReady()
  const existing = await db.one<{ month: string }>('month_attributes', { columns: 'month', eq: { month } })
  if (existing) await db.update('month_attributes', { is_locked: locked ? 1 : 0 }, { eq: { month } })
  else await db.insert('month_attributes', { month, is_locked: locked ? 1 : 0 })
  if (locked) lockedMonths.add(month)
  else lockedMonths.delete(month)
}

export async function setDayLocked(date: string, locked: boolean): Promise<void> {
  await ensureReady()
  const existing = await db.one<{ date: string }>('day_attributes', { columns: 'date', eq: { date } })
  if (existing) await db.update('day_attributes', { is_locked: locked ? 1 : 0 }, { eq: { date } })
  else await db.insert('day_attributes', { date, is_locked: locked ? 1 : 0 })
  if (locked) lockedDays.add(date)
  else lockedDays.delete(date)
}

// ===== 数据导出 =====

function csvField(value: string | number): string {
  const s = String(value)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function expensesToCSV(expenses: Expense[], txTypes: TxTypeConfig[]): string {
  const headers = ['日期', '一级分类', '二级分类', '金额(元)', '支付方式', '备注', '收支类型', '是否非日常']
  const typeMap = new Map(txTypes.map((t) => [t.code, t.name]))
  const rows = expenses.map((e) =>
    [e.date, e.category_l1, e.category_l2, e.amount.toFixed(2), e.payment_method, e.note, typeMap.get(e.type) || '未定义', e.is_non_daily ? '非日常' : '日常']
      .map(csvField)
      .join(',')
  )
  return '\uFEFF' + [headers.map(csvField).join(','), ...rows].join('\n')
}

// ===== 分类管理 =====

type SubRow = {
  id: number; category_id: number; name: string; is_default: number; default_note: string;
  default_payment_method: string; default_amount: number; default_type: string;
  default_is_non_daily: number; sort_order: number;
}

export async function getCategories(): Promise<CategoryWithChildren[]> {
  await ensureReady()
  const catRows = await db.list<{ id: number; name: string; icon: string; sort_order: number; is_default: number }>('categories', {
    order: [{ column: 'sort_order' }, { column: 'id' }],
  })
  const subRows = await db.list<SubRow>('subcategories', {
    columns: 'id, category_id, name, is_default, default_note, default_payment_method, default_amount, default_type, default_is_non_daily, sort_order',
    order: [{ column: 'sort_order' }, { column: 'id' }],
  })
  const subMap: Record<number, SubCategoryChild[]> = {}
  for (const s of subRows) {
    if (!subMap[s.category_id]) subMap[s.category_id] = []
    subMap[s.category_id].push({
      id: s.id, name: s.name, is_default: s.is_default === 1,
      default_note: s.default_note || '', default_payment_method: s.default_payment_method || '',
      default_amount: s.default_amount || 0, default_type: (s.default_type as TransactionType) || 'expense',
      default_is_non_daily: s.default_is_non_daily === 1,
    })
  }
  return catRows.map((c) => ({
    id: c.id, name: c.name, icon: c.icon, is_default: c.is_default === 1, children: subMap[c.id] || [],
  }))
}

export async function addCategory(name: string, icon: string): Promise<number> {
  await ensureReady()
  const sortOrder = await db.nextSortOrder('categories')
  const row = await db.insert<{ id: number }>('categories', { name, icon, sort_order: sortOrder })
  return row.id
}

export async function deleteCategory(id: number): Promise<void> {
  await ensureReady()
  const subs = await db.list<{ id: number }>('subcategories', { columns: 'id', eq: { category_id: id } })
  const subIds = subs.map((s) => s.id)
  if (subIds.length > 0) await db.removeWhere('subcategory_rules', { in: { subcategory_id: subIds } })
  await db.remove('subcategories', { eq: { category_id: id } })
  await db.remove('categories', { eq: { id } })
  await reloadSubRules()
}

export async function updateCategoryName(id: number, name: string): Promise<void> {
  await ensureReady()
  await db.update('categories', { name }, { eq: { id } })
}

export async function updateCategoryIcon(id: number, icon: string): Promise<void> {
  await ensureReady()
  await db.update('categories', { icon }, { eq: { id } })
}

export async function toggleCategoryDefault(id: number, is_default: boolean): Promise<void> {
  await ensureReady()
  await db.update('categories', { is_default: is_default ? 1 : 0 }, { eq: { id } })
}

export async function addSubCategory(categoryId: number, name: string): Promise<number> {
  await ensureReady()
  const sortOrder = await db.nextSortOrder('subcategories', { column: 'category_id', value: categoryId })
  const row = await db.insert<{ id: number }>('subcategories', { category_id: categoryId, name, is_default: 0, sort_order: sortOrder })
  return row.id
}

export async function deleteSubCategory(id: number): Promise<void> {
  await ensureReady()
  await db.remove('subcategory_rules', { eq: { subcategory_id: id } })
  await db.remove('subcategories', { eq: { id } })
  await reloadSubRules()
}

export async function updateSubCategoryName(id: number, name: string): Promise<void> {
  await ensureReady()
  await db.update('subcategories', { name }, { eq: { id } })
}

export async function toggleSubCategoryDefault(id: number, is_default: boolean): Promise<void> {
  await ensureReady()
  await db.update('subcategories', { is_default: is_default ? 1 : 0 }, { eq: { id } })
  if (is_default && (subRules.get(id)?.length ?? 0) === 0) {
    await db.insert('subcategory_rules', { subcategory_id: id, sort_order: 0, enabled: 1, conditions: '[]', amount: 0 })
    await reloadSubRules()
  }
}

export async function updateSubCategoryDefaults(id: number, defaults: {
  default_note?: string; default_payment_method?: string; default_amount?: number;
  default_type?: TransactionType; default_is_non_daily?: boolean;
}): Promise<void> {
  await ensureReady()
  const patch: Record<string, unknown> = {}
  if (defaults.default_note !== undefined) patch.default_note = defaults.default_note
  if (defaults.default_payment_method !== undefined) patch.default_payment_method = defaults.default_payment_method
  if (defaults.default_amount !== undefined) patch.default_amount = defaults.default_amount
  if (defaults.default_type !== undefined) patch.default_type = defaults.default_type
  if (defaults.default_is_non_daily !== undefined) patch.default_is_non_daily = defaults.default_is_non_daily ? 1 : 0
  if (Object.keys(patch).length === 0) return
  await db.update('subcategories', patch, { eq: { id } })
}

/** 批量更新排序：并行发 N 条 UPDATE（个人数据量很小，N 一般 < 60） */
async function reorder(table: string, orderedIds: number[]): Promise<void> {
  await ensureReady()
  await Promise.all(orderedIds.map((id, i) => db.update(table, { sort_order: i }, { eq: { id } })))
}

export async function reorderCategories(orderedIds: number[]): Promise<void> {
  if (orderedIds.length === 0) return
  await reorder('categories', orderedIds)
}

export async function reorderSubCategories(orderedIds: number[]): Promise<void> {
  if (orderedIds.length === 0) return
  await reorder('subcategories', orderedIds)
}

// ===== 小类条件规则 =====

export async function addSubcategoryRule(
  subId: number,
  conditions: RuleCondition[] = [],
  amount: number = 0
): Promise<number> {
  await ensureReady()
  const sortOrder = await db.nextSortOrder('subcategory_rules', { column: 'subcategory_id', value: subId })
  const row = await db.insert<{ id: number }>('subcategory_rules', {
    subcategory_id: subId, sort_order: sortOrder, enabled: 1,
    conditions: serializeConditions(conditions), amount,
  })
  await reloadSubRules()
  return row.id
}

export async function updateSubcategoryRule(
  id: number,
  patch: { enabled?: boolean; conditions?: RuleCondition[]; amount?: number }
): Promise<void> {
  await ensureReady()
  const update: Record<string, unknown> = {}
  if (patch.enabled !== undefined) update.enabled = patch.enabled ? 1 : 0
  if (patch.conditions !== undefined) update.conditions = serializeConditions(patch.conditions)
  if (patch.amount !== undefined) update.amount = patch.amount
  if (Object.keys(update).length === 0) return
  await db.update('subcategory_rules', update, { eq: { id } })
  await reloadSubRules()
}

export async function deleteSubcategoryRule(id: number): Promise<void> {
  await ensureReady()
  await db.remove('subcategory_rules', { eq: { id } })
  await reloadSubRules()
}

export async function deleteSubcategoryRules(subId: number): Promise<void> {
  await ensureReady()
  await db.remove('subcategory_rules', { eq: { subcategory_id: subId } })
  await reloadSubRules()
}

export interface ResolvedSubDefaults {
  matched: boolean
  amount: number
  note: string
  payment_method: string
  type: TransactionType
  is_non_daily: boolean
}

export function resolveSubDefaults(
  sub: Pick<SubCategoryChild, 'id' | 'default_note' | 'default_payment_method' | 'default_type' | 'default_is_non_daily'>,
  date: string
): ResolvedSubDefaults {
  const amount = matchSubcategoryAmount(sub.id, date)
  return {
    matched: amount !== null,
    amount: amount ?? 0,
    note: sub.default_note || '',
    payment_method: sub.default_payment_method || '',
    type: sub.default_type || 'expense',
    is_non_daily: sub.default_is_non_daily || false,
  }
}

export async function reorderSubcategoryRules(orderedIds: number[]): Promise<void> {
  if (orderedIds.length === 0) return
  await reorder('subcategory_rules', orderedIds)
  await reloadSubRules()
}

// ===== 支付方式配置 =====

export async function getPaymentMethods(): Promise<PaymentMethodConfig[]> {
  await ensureReady()
  return db.list<PaymentMethodConfig>('payment_methods', {
    columns: 'id, name, icon', order: [{ column: 'sort_order' }, { column: 'id' }],
  })
}

export async function addPaymentMethod(name: string, icon: string): Promise<void> {
  await ensureReady()
  const sortOrder = await db.nextSortOrder('payment_methods')
  await db.insert('payment_methods', { name, icon, sort_order: sortOrder })
}

export async function deletePaymentMethod(id: number): Promise<void> {
  await ensureReady()
  await db.remove('payment_methods', { eq: { id } })
}

export async function updatePaymentMethodName(id: number, name: string): Promise<void> {
  await ensureReady()
  const old = await db.one<{ name: string }>('payment_methods', { columns: 'name', eq: { id } })
  const oldName = old?.name
  await db.update('payment_methods', { name }, { eq: { id } })
  if (oldName && oldName !== name) {
    await db.update('expenses', { payment_method: name }, { eq: { payment_method: oldName } })
    await db.update('subcategories', { default_payment_method: name }, { eq: { default_payment_method: oldName } })
  }
}

export async function updatePaymentMethodIcon(id: number, icon: string): Promise<void> {
  await ensureReady()
  await db.update('payment_methods', { icon }, { eq: { id } })
}

export async function reorderPaymentMethods(orderedIds: number[]): Promise<void> {
  if (orderedIds.length === 0) return
  await reorder('payment_methods', orderedIds)
}

export async function countExpensesByPaymentMethod(name: string): Promise<number> {
  await ensureReady()
  return db.count('expenses', { eq: { payment_method: name } })
}

// ===== 收支类型配置 =====

export async function getTxTypes(): Promise<TxTypeConfig[]> {
  await ensureReady()
  const rows = await db.list<{ id: number; code: string; name: string; icon: string; category: string }>('tx_types', {
    columns: 'id, code, name, icon, category', order: [{ column: 'sort_order' }, { column: 'id' }],
  })
  return rows.map((r) => ({
    id: r.id, code: r.code, name: r.name, icon: r.icon,
    category: (['expense', 'income', 'ignore'].includes(r.category) ? r.category : 'ignore') as TxCategory,
  }))
}

export async function addTxType(name: string, icon: string, category: TxCategory): Promise<void> {
  await ensureReady()
  const sortOrder = await db.nextSortOrder('tx_types')
  const row = await db.insert<{ id: number }>('tx_types', { code: '', name, icon, category, sort_order: sortOrder })
  await db.update('tx_types', { code: `t_${row.id}` }, { eq: { id: row.id } })
}

export async function deleteTxType(id: number): Promise<void> {
  await ensureReady()
  await db.remove('tx_types', { eq: { id } })
}

export async function updateTxTypeName(id: number, name: string): Promise<void> {
  await ensureReady()
  await db.update('tx_types', { name }, { eq: { id } })
}

export async function updateTxTypeIcon(id: number, icon: string): Promise<void> {
  await ensureReady()
  await db.update('tx_types', { icon }, { eq: { id } })
}

export async function reorderTxTypes(orderedIds: number[]): Promise<void> {
  if (orderedIds.length === 0) return
  await reorder('tx_types', orderedIds)
}

export async function countExpensesByType(code: string): Promise<number> {
  await ensureReady()
  return db.count('expenses', { eq: { type: code } })
}

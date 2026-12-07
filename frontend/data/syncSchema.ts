// 离线优先 · 同步结构与字段定义
//
// 设计要点（用户拍板）：
// - 本地 SQLite 是唯一工作库，App 日常读写全走本地；Supabase 只在用户点「同步」时推拉。
// - 每条记录带一个全局唯一码 sync_id：本地生成、云端认它，自增 id 各管各的（本地 id 不与云端 id 对应）。
// - 结构版本号：本地改表结构时 +1；同步时比对，不一致就提示用户执行远程 SQL 后再对齐。
// - 删除用墓碑标记（deleted_at），不物理删除，保证删除能同步到另一端。
//
// 本文件是「哪些表参与同步」的唯一权威。新增可同步表时，只改这里 + sync.ts 的字段映射。

/** 本地库结构版本：每次改本地表结构手动 +1（见下方 SCHEMA_CHANGELOG） */
export const LOCAL_SCHEMA_VERSION = 1

/** 结构版本变更记录（写进 CHANGELOG 用，也方便日后回溯） */
export const SCHEMA_CHANGELOG: Record<number, string> = {
  1: '初始离线优先结构：业务表加 sync_id / updated_at / deleted_at，新增 sync_meta',
}

/** 参与同步的业务表（不含节假日全局表——节假日仍走独立联网更新） */
export const SYNC_TABLES = [
  'expenses',
  'categories',
  'subcategories',
  'subcategory_rules',
  'budgets',
  'payment_methods',
  'tx_types',
  'day_attributes',
  'month_attributes',
] as const

export type SyncTable = (typeof SYNC_TABLES)[number]

/**
 * 每张表的「业务主键」：用于在本地和云端之间定位同一条记录。
 * - 有自增 id 的表用 sync_id（全局唯一码）
 * - 日期锁表用天然联合主键（user_id + date / month），不需要 sync_id
 */
export const TABLE_KEY: Record<SyncTable, { kind: 'sync_id' | 'natural'; columns?: string[] }> = {
  expenses: { kind: 'sync_id' },
  categories: { kind: 'sync_id' },
  subcategories: { kind: 'sync_id' },
  subcategory_rules: { kind: 'sync_id' },
  budgets: { kind: 'sync_id' },
  payment_methods: { kind: 'sync_id' },
  tx_types: { kind: 'sync_id' },
  day_attributes: { kind: 'natural', columns: ['date'] },
  month_attributes: { kind: 'natural', columns: ['month'] },
}

/**
 * 每张表在同步时需要传输的业务字段（不含 id / user_id / 同步字段）。
 * 同步层只认这些字段；改表结构时在这里加字段。
 */
export const TABLE_COLUMNS: Record<SyncTable, string[]> = {
  expenses: ['amount', 'category_l1', 'category_l2', 'date', 'note', 'payment_method', 'type', 'is_non_daily'],
  categories: ['name', 'icon', 'sort_order', 'is_default'],
  subcategories: ['category_id', 'name', 'is_default', 'sort_order', 'default_payment_method', 'default_is_non_daily', 'default_amount', 'default_note', 'default_type'],
  subcategory_rules: ['subcategory_id', 'sort_order', 'enabled', 'conditions', 'amount'],
  budgets: ['month', 'amount'],
  payment_methods: ['name', 'icon', 'sort_order'],
  tx_types: ['code', 'name', 'icon', 'category', 'sort_order'],
  day_attributes: ['date', 'is_locked'],
  month_attributes: ['month', 'is_locked'],
}

/** 需要把 sync_id 还原成本地自增 id 的外键映射（同步拉取时用） */
export const FOREIGN_KEYS: Record<string, { table: SyncTable; column: string }> = {
  category_id: { table: 'categories', column: 'category_id' },
  subcategory_id: { table: 'subcategories', column: 'subcategory_id' },
}

/** 生成一个全局唯一码（同步键）。用原生 crypto，不引第三方库。 */
export function newSyncId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  // 兜底（老 webview 没有 randomUUID）：时间戳 + 随机数
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 当前时间戳（ISO 字符串），用于 updated_at 冲突判定 */
export function nowIso(): string {
  return new Date().toISOString()
}

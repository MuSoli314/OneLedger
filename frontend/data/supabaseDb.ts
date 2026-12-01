import { supabase } from './supabase'

/**
 * Supabase 数据访问底层封装。
 * - 所有业务表都带 user_id，由数据库行级安全（RLS）保证「只能读写自己的数据」；
 *   这里在读操作时自动加 user_id 条件、写操作时自动注入 user_id（双保险）。
 * - holidays / holiday_years 是全局共享表，不带 user_id。
 */

let cachedUserId: string | null = null

/** 退出登录时清掉缓存的用户 id */
export function clearUserIdCache(): void {
  cachedUserId = null
}

/** 取当前登录用户 id（缓存在内存，避免每次请求都问 Supabase） */
export async function getUserId(): Promise<string> {
  if (cachedUserId) return cachedUserId
  const { data, error } = await supabase.auth.getUser()
  if (error || !data.user) throw new Error('未登录，请先登录')
  cachedUserId = data.user.id
  return cachedUserId
}

export interface QueryOptions {
  columns?: string
  /** 等值条件（字段名 -> 值） */
  eq?: Record<string, string | number | boolean>
  /** 大于等于 */
  gte?: Record<string, string | number>
  /** 小于等于 */
  lte?: Record<string, string | number>
  /** IN 查询 */
  in?: Record<string, (string | number)[]>
  /** 模糊匹配（like，调用方自行拼 %） */
  like?: Record<string, string>
  order?: { column: string; ascending?: boolean }[]
  limit?: number
  offset?: number
  /** 全局表（节假日）不加 user_id 过滤 */
  global?: boolean
}

/** 查多行。业务表自动限定当前用户 */
export async function list<T>(table: string, opts: QueryOptions = {}): Promise<T[]> {
  let q = supabase.from(table).select(opts.columns ?? '*')
  if (!opts.global) q = q.eq('user_id', await getUserId())
  for (const [k, v] of Object.entries(opts.eq ?? {})) q = q.eq(k, v)
  for (const [k, v] of Object.entries(opts.gte ?? {})) q = q.gte(k, v)
  for (const [k, v] of Object.entries(opts.lte ?? {})) q = q.lte(k, v)
  for (const [k, v] of Object.entries(opts.like ?? {})) q = q.like(k, v)
  for (const [k, v] of Object.entries(opts.in ?? {})) q = q.in(k, v)
  for (const o of opts.order ?? []) q = q.order(o.column, { ascending: o.ascending ?? true })
  if (opts.limit !== undefined) q = q.range(opts.offset ?? 0, (opts.offset ?? 0) + opts.limit - 1)
  const { data, error } = await q
  if (error) throw error
  return (data ?? []) as T[]
}

/** 查单行 */
export async function one<T>(table: string, opts: QueryOptions = {}): Promise<T | null> {
  const rows = await list<T>(table, { ...opts, limit: 1 })
  return rows[0] ?? null
}

/** 计数（用 head:true 不取数据，只拿总数） */
export async function count(table: string, opts: QueryOptions = {}): Promise<number> {
  if (!opts.global) await getUserId()
  let q = supabase.from(table).select('*', { count: 'exact', head: true })
  if (!opts.global) q = q.eq('user_id', await getUserId())
  for (const [k, v] of Object.entries(opts.eq ?? {})) q = q.eq(k, v)
  for (const [k, v] of Object.entries(opts.gte ?? {})) q = q.gte(k, v)
  for (const [k, v] of Object.entries(opts.lte ?? {})) q = q.lte(k, v)
  const { count: n, error } = await q
  if (error) throw error
  return n ?? 0
}

/** 插入一行，返回整行（含数据库生成的 id） */
export async function insert<T>(table: string, row: Record<string, unknown>, opts: { global?: boolean } = {}): Promise<T> {
  const payload = opts.global ? row : { ...row, user_id: await getUserId() }
  const { data, error } = await supabase.from(table).insert(payload).select().single()
  if (error) throw error
  return data as T
}

/** 批量插入，返回插入的行 */
export async function insertMany<T>(table: string, rows: Record<string, unknown>[], opts: { global?: boolean } = {}): Promise<T[]> {
  if (rows.length === 0) return []
  const uid = opts.global ? null : await getUserId()
  const payload = rows.map((r) => (uid ? { ...r, user_id: uid } : r))
  const { data, error } = await supabase.from(table).insert(payload).select()
  if (error) throw error
  return (data ?? []) as T[]
}

/** 按条件更新（业务表自动限定当前用户） */
export async function update(table: string, patch: Record<string, unknown>, opts: QueryOptions): Promise<void> {
  if (!opts.global) await getUserId()
  let q = supabase.from(table).update(patch)
  if (!opts.global) q = q.eq('user_id', await getUserId())
  for (const [k, v] of Object.entries(opts.eq ?? {})) q = q.eq(k, v)
  const { error } = await q
  if (error) throw error
}

/** 按条件删除（业务表自动限定当前用户） */
export async function remove(table: string, opts: QueryOptions): Promise<void> {
  if (!opts.global) await getUserId()
  let q = supabase.from(table).delete()
  if (!opts.global) q = q.eq('user_id', await getUserId())
  for (const [k, v] of Object.entries(opts.eq ?? {})) q = q.eq(k, v)
  const { error } = await q
  if (error) throw error
}

/** 按条件删除（支持 in / gte 等更复杂条件） */
export async function removeWhere(table: string, opts: QueryOptions): Promise<void> {
  if (!opts.global) await getUserId()
  let q = supabase.from(table).delete()
  if (!opts.global) q = q.eq('user_id', await getUserId())
  for (const [k, v] of Object.entries(opts.eq ?? {})) q = q.eq(k, v)
  for (const [k, v] of Object.entries(opts.in ?? {})) q = q.in(k, v)
  for (const [k, v] of Object.entries(opts.gte ?? {})) q = q.gte(k, v)
  for (const [k, v] of Object.entries(opts.lte ?? {})) q = q.lte(k, v)
  const { error } = await q
  if (error) throw error
}

/** 取当前用户某表的最大 sort_order（新增时排到末尾用） */
export async function nextSortOrder(table: string, scope?: { column: string; value: string | number }): Promise<number> {
  let q = supabase.from(table).select('sort_order').order('sort_order', { ascending: false }).limit(1)
  q = q.eq('user_id', await getUserId())
  if (scope) q = q.eq(scope.column, scope.value)
  const { data, error } = await q
  if (error) throw error
  return ((data?.[0]?.sort_order as number | null) ?? -1) + 1
}

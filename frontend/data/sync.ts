// 离线优先 · 手动同步引擎
//
// 由用户在界面点「同步」按钮触发（不做后台自动同步，方便测试与观察）。
// 流程：
//   1. 结构版本校验：本地 vs 云端，不一致则拒绝同步并提示用户执行 supabase/sync_setup.sql
//   2. 首次同步：本地账目为空 → 从云端全量拉取，写入本地
//   3. 常规同步：push（本地变更上传）→ pull（云端变更下载）
//      冲突策略：updated_at 较晚者胜（单人使用，极少冲突）
//      删除：墓碑标记 deleted_at，不物理删除
//
// 关键难点：本地和云端的自增 id 各自独立，靠 sync_id 对账；
//   外键 category_id / subcategory_id 存的是「父记录的自增 id」，
//   跨端转换要走三步：云端父id → 父sync_id → 本地父id（反向同理）。

import { supabase } from './supabase'
import { getDb as getLocalDbDirect, getMeta, setMeta } from './localDb'
import type { DbConnection } from './webDb'
import { SYNC_TABLES, TABLE_COLUMNS, type SyncTable, newSyncId, nowIso } from './syncSchema'

export interface SyncResult {
  ok: boolean
  message: string
  pushed: number
  pulled: number
  schemaMismatch?: { local: number; cloud: number }
}

/** 父表（有外键被引用的表）的映射：sync_id ↔ 本地id ↔ 云端id */
interface ParentMap {
  syncToLocal: Map<string, number>
  localToSync: Map<number, string>
  syncToCloud: Map<string, number>
  cloudToSync: Map<number, string>
}

function emptyParentMap(): ParentMap {
  return {
    syncToLocal: new Map(), localToSync: new Map(),
    syncToCloud: new Map(), cloudToSync: new Map(),
  }
}

/** 拉取/写入顺序：父表在前，子表在后（外键依赖） */
const SYNC_ORDER: SyncTable[] = [
  'categories', 'subcategories', 'subcategory_rules',
  'payment_methods', 'tx_types', 'budgets', 'expenses',
  'day_attributes', 'month_attributes',
]

const LOCK_TABLES = new Set<SyncTable>(['day_attributes', 'month_attributes'])

/** 获取云端结构版本（未执行同步结构脚本时返回 null） */
async function getCloudSchemaVersion(): Promise<number | null> {
  const { data, error } = await supabase
    .from('sync_meta')
    .select('value')
    .eq('key', 'schema_version')
    .maybeSingle()
  if (error) return null
  const v = Number(data?.value)
  return Number.isFinite(v) && v > 0 ? v : null
}

/** 同步主入口：由「同步」按钮调用 */
export async function syncNow(): Promise<SyncResult> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, message: '请先登录', pushed: 0, pulled: 0 }

  // 1. 结构版本校验
  const localV = Number(await getMeta('schema_version') ?? '0')
  const cloudV = await getCloudSchemaVersion()
  if (cloudV === null) {
    return {
      ok: false,
      message: '云端尚未启用同步结构。请在 Supabase SQL Editor 执行 supabase/sync_setup.sql 后再同步。',
      pushed: 0, pulled: 0,
    }
  }
  if (localV !== cloudV) {
    return {
      ok: false,
      message: `结构版本不一致（本地 ${localV} / 云端 ${cloudV}）。请先执行对应的结构更新 SQL。`,
      pushed: 0, pulled: 0,
      schemaMismatch: { local: localV, cloud: cloudV },
    }
  }

  const conn = await getLocalDbDirect()
  try {
    // 2. 首次同步：本地记录没有 sync_id（旧库升级）→ 先与云端对账，把 sync_id 抄回本地
    const noSync = await conn.select<{ cnt: number }[]>(
      'SELECT COUNT(*) AS cnt FROM expenses WHERE sync_id IS NULL OR sync_id = \'\''
    )
    const needsReconcile = (noSync[0]?.cnt ?? 0) > 0

    // 3. 预加载父表映射（categories / subcategories 的 id 三端对照）
    let maps = await buildParentMaps(conn)

    let pushed = 0
    let pulled = 0
    if (needsReconcile) {
      // 对账：保留本地数据，按内容配对云端记录，抄回 sync_id
      const reconciled = await reconcileWithCloud(conn)
      maps = await buildParentMaps(conn) // 对账后重建映射
      pushed = reconciled.pushed
      pulled = reconciled.pulled
    } else {
      pushed = await pushLocalChanges(conn, maps)
      // push 后本地可能新增了父记录，重建映射再 pull
      const freshMaps = await buildParentMaps(conn)
      pulled = await pullCloudChanges(conn, freshMaps)
    }
    await setMeta('last_sync_at', nowIso())
    return {
      ok: true,
      message: needsReconcile
        ? `首次对账完成：拉取 ${pulled} 条，上传 ${pushed} 条`
        : `同步完成：上传 ${pushed} 条，下载 ${pulled} 条`,
      pushed, pulled,
    }
  } catch (err) {
    console.error('[OneLedger] 同步失败:', err)
    return {
      ok: false,
      message: `同步失败：${err instanceof Error ? err.message : String(err)}`,
      pushed: 0, pulled: 0,
    }
  }
}

/** 建父表映射：读本地与云端的 categories / subcategories 的 id ↔ sync_id */
async function buildParentMaps(conn: DbConnection): Promise<Record<'categories' | 'subcategories', ParentMap>> {
  const result = {
    categories: emptyParentMap(),
    subcategories: emptyParentMap(),
  }
  for (const parent of ['categories', 'subcategories'] as const) {
    // 本地
    const localRows = await conn.select<{ id: number; sync_id: string }[]>(`SELECT id, sync_id FROM ${parent}`)
    for (const r of localRows) {
      result[parent].localToSync.set(r.id, r.sync_id)
      result[parent].syncToLocal.set(r.sync_id, r.id)
    }
    // 云端
    const { data } = await supabase.from(parent).select('id, sync_id')
    for (const r of (data ?? []) as { id: number; sync_id: string }[]) {
      result[parent].cloudToSync.set(r.id, r.sync_id)
      result[parent].syncToCloud.set(r.sync_id, r.id)
    }
  }
  return result
}

/** 把云端外键（父记录云端id）转成本地外键（父记录本地id） */
function fkCloudToLocal(value: unknown, column: string, maps: Record<'categories' | 'subcategories', ParentMap>): unknown {
  if (typeof value !== 'number') return value
  if (column === 'category_id') {
    const sync = maps.categories.cloudToSync.get(value)
    return sync ? maps.categories.syncToLocal.get(sync) ?? null : null
  }
  if (column === 'subcategory_id') {
    const sync = maps.subcategories.cloudToSync.get(value)
    return sync ? maps.subcategories.syncToLocal.get(sync) ?? null : null
  }
  return value
}

/** 把本地外键（父记录本地id）转成云端外键（父记录云端id） */
function fkLocalToCloud(value: unknown, column: string, maps: Record<'categories' | 'subcategories', ParentMap>): unknown {
  if (typeof value !== 'number') return value
  if (column === 'category_id') {
    const sync = maps.categories.localToSync.get(value)
    return sync ? maps.categories.syncToCloud.get(sync) ?? value : value
  }
  if (column === 'subcategory_id') {
    const sync = maps.subcategories.localToSync.get(value)
    return sync ? maps.subcategories.syncToCloud.get(sync) ?? value : value
  }
  return value
}

/** 布尔字段归一（云端可能是 boolean 或 0/1） */
function normalizeBool(column: string, value: unknown): unknown {
  if (['is_non_daily', 'is_default', 'enabled', 'default_is_non_daily'].includes(column)) {
    return value ? 1 : 0
  }
  return value
}

/**
 * 时间归一：云端 TIMESTAMPTZ 形如 2026-12-01T15:04:10.644842+00:00（微秒），
 * 本地触发器形如 2026-12-01T15:04:10.644Z（毫秒）。统一成 UTC 毫秒 ISO，
 * 保证 updated_at 的字符串比较（冲突判定 / 增量筛选）两端一致。
 */
function normalizeTime(value: unknown): string {
  if (!value) return nowIso()
  const t = Date.parse(String(value))
  return Number.isFinite(t) ? new Date(t).toISOString() : nowIso()
}

/** 云端读表：按表决定列（锁表没有 created_at/deleted_at） */
async function fetchCloudTable(table: SyncTable, since?: string): Promise<Record<string, unknown>[]> {
  const isLock = LOCK_TABLES.has(table)
  const cols = isLock
    ? [...TABLE_COLUMNS[table], 'updated_at']
    : [...TABLE_COLUMNS[table], 'sync_id', 'updated_at', 'deleted_at', ...(table === 'expenses' ? ['created_at'] : [])]
  let q = supabase.from(table).select(cols.join(', '))
  if (since) q = q.gt('updated_at', since)
  const { data, error } = await q
  if (error) throw new Error(`读取云端 ${table} 失败: ${error.message}`)
  return (data ?? []) as unknown as Record<string, unknown>[]
}

/**
 * 配置表的自然唯一键：从云端 pull 插入本地时，用它在「默认数据已存在」的情况下对齐。
 * 否则分库后新库自带默认分类、云端又有历史同名分类，插入会撞本地 UNIQUE 约束、整个同步中断。
 */
const UNIQUE_TARGET: Partial<Record<SyncTable, string>> = {
  categories: 'name',
  payment_methods: 'name',
  tx_types: 'code',
  budgets: 'month',
}

/** 生成「插入或按自然键对齐」的 SQL：有唯一键的表用 ON CONFLICT DO UPDATE，避免同名冲突打断同步 */
function upsertInsertSql(table: SyncTable, allCols: string[], placeholders: string): string {
  const base = `INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${placeholders})`
  const conflict = UNIQUE_TARGET[table]
  if (!conflict) return base
  const cols = TABLE_COLUMNS[table]
  const setCols = [...cols.filter((c) => c !== conflict), 'sync_id', 'updated_at']
  return `${base} ON CONFLICT(${conflict}) DO UPDATE SET ${setCols.map((c) => `${c} = excluded.${c}`).join(', ')}`
}

// ===== 首次对账：本地旧库（无 sync_id）与云端记录按内容配对 =====

/** 账目内容签名：用于判断本地与云端是不是同一笔 */
function expenseSignature(r: Record<string, unknown>): string {
  return [
    String(r.date ?? ''),
    Number(r.amount ?? 0).toFixed(2),
    String(r.category_l1 ?? ''),
    String(r.category_l2 ?? ''),
    String(r.note ?? ''),
    String(r.payment_method ?? ''),
    String(r.type ?? 'expense'),
    r.is_non_daily ? '1' : '0',
  ].join('|')
}

/**
 * 多重集配对：同签名允许多条，一一认领，绝不会把同一条云端记录认领两次。
 * 这是修复「本地有内容完全相同的重复账 → 抄回同一个 sync_id → 唯一约束冲突」的关键。
 */
function pairMultiset<T>(
  localSigs: string[],
  cloudRows: T[],
  sigOf: (row: T) => string
): { pairOf: (T | null)[]; unclaimedCloud: T[] } {
  const groups = new Map<string, T[]>()
  for (const row of cloudRows) {
    const s = sigOf(row)
    const g = groups.get(s)
    if (g) g.push(row)
    else groups.set(s, [row])
  }
  const claimed = new Set<T>()
  const pairOf = localSigs.map((s) => {
    const row = (groups.get(s) ?? []).find((r) => !claimed.has(r)) ?? null
    if (row) claimed.add(row)
    return row
  })
  return { pairOf, unclaimedCloud: cloudRows.filter((r) => !claimed.has(r)) }
}

/** 对账上下文：把本地/云端的外键 id 都归一成「父级天然名」，构造跨端一致的签名 */
interface ReconCtx {
  localCatName: Map<number, string>
  cloudCatName: Map<number, string>
  localSubPath: Map<number, string>   // subcategory id -> 「父分类名|小类名」
  cloudSubPath: Map<number, string>
}

async function buildReconCtx(conn: DbConnection): Promise<ReconCtx> {
  const ctx: ReconCtx = {
    localCatName: new Map(), cloudCatName: new Map(),
    localSubPath: new Map(), cloudSubPath: new Map(),
  }
  const localCats = await conn.select<{ id: number; name: string }[]>('SELECT id, name FROM categories')
  for (const r of localCats) ctx.localCatName.set(r.id, String(r.name))
  const { data: cloudCats } = await supabase.from('categories').select('id, name')
  for (const r of (cloudCats ?? []) as { id: number; name: string }[]) ctx.cloudCatName.set(r.id, String(r.name))

  const localSubs = await conn.select<{ id: number; category_id: number; name: string }[]>(
    'SELECT id, category_id, name FROM subcategories'
  )
  for (const r of localSubs) ctx.localSubPath.set(r.id, `${ctx.localCatName.get(r.category_id) ?? ''}|${r.name}`)
  const { data: cloudSubs } = await supabase.from('subcategories').select('id, category_id, name')
  for (const r of (cloudSubs ?? []) as { id: number; category_id: number; name: string }[]) {
    ctx.cloudSubPath.set(r.id, `${ctx.cloudCatName.get(r.category_id) ?? ''}|${r.name}`)
  }
  return ctx
}

/** 配置表的跨端一致签名（side 决定外键用本地还是云端的映射） */
function configSignature(
  table: SyncTable, row: Record<string, unknown>, ctx: ReconCtx, side: 'local' | 'cloud'
): string {
  const catMap = side === 'local' ? ctx.localCatName : ctx.cloudCatName
  const subMap = side === 'local' ? ctx.localSubPath : ctx.cloudSubPath
  switch (table) {
    case 'categories': return String(row.name ?? '')
    case 'subcategories': return `${catMap.get(Number(row.category_id)) ?? ''}|${row.name ?? ''}`
    case 'subcategory_rules':
      return `${subMap.get(Number(row.subcategory_id)) ?? ''}|${row.conditions ?? ''}|${row.sort_order ?? 0}`
    case 'budgets': return String(row.month ?? '')
    case 'payment_methods': return String(row.name ?? '')
    case 'tx_types': return String(row.code ?? '')
    default: return ''
  }
}

const CONFIG_TABLES: SyncTable[] = [
  'categories', 'subcategories', 'subcategory_rules', 'budgets', 'payment_methods', 'tx_types',
]

/**
 * 对账策略（用户拍板：保留本地旧数据）：
 * - 云端有记录的，按内容签名把 sync_id 抄回本地（本地数据不动）
 * - 本地有云端没有的，生成本地 sync_id，后续 push 上去
 * - 云端有本地没有的，拉到本地
 * 这样两端认出是同一条，不会变成重复账。
 * 签名相同有多条时用多重集配对，一一认领，避免 sync_id 撞车。
 */
async function reconcileWithCloud(conn: DbConnection): Promise<{ pushed: number; pulled: number }> {
  // 1. 一次性读云端全部可同步表
  const cloudData: Partial<Record<SyncTable, Record<string, unknown>[]>> = {}
  for (const t of SYNC_ORDER) cloudData[t] = await fetchCloudTable(t)

  // 2. 父子映射上下文（用于跨端一致签名）
  const ctx = await buildReconCtx(conn)

  // 3. expenses 多重集配对
  const cloudExpenses = cloudData.expenses ?? []
  const localExpenses = await conn.select<Record<string, unknown>[]>(
    'SELECT id, amount, category_l1, category_l2, date, note, payment_method, type, is_non_daily FROM expenses WHERE sync_id IS NULL OR sync_id = \'\''
  )
  const expPair = pairMultiset(localExpenses.map(expenseSignature), cloudExpenses, expenseSignature)
  for (let i = 0; i < localExpenses.length; i++) {
    const cloud = expPair.pairOf[i]
    await conn.execute(
      'UPDATE expenses SET sync_id = $1, updated_at = $2 WHERE id = $3',
      [cloud?.sync_id ? String(cloud.sync_id) : newSyncId(), normalizeTime(cloud?.updated_at), localExpenses[i].id]
    )
  }

  // 4. 配置表多重集配对（复合签名，解决小类名/规则条件重复的问题）
  const cloudUnclaimed: Partial<Record<SyncTable, Record<string, unknown>[]>> = {
    expenses: expPair.unclaimedCloud,
  }
  for (const table of CONFIG_TABLES) {
    const cloudRows = cloudData[table] ?? []
    const localRows = await conn.select<Record<string, unknown>[]>(
      `SELECT * FROM ${table} WHERE sync_id IS NULL OR sync_id = ''`
    )
    const pair = pairMultiset(
      localRows.map((r) => configSignature(table, r, ctx, 'local')),
      cloudRows,
      (r) => configSignature(table, r, ctx, 'cloud')
    )
    for (let i = 0; i < localRows.length; i++) {
      const cloud = pair.pairOf[i]
      await conn.execute(
        `UPDATE ${table} SET sync_id = $1, updated_at = $2 WHERE id = $3`,
        [cloud?.sync_id ? String(cloud.sync_id) : newSyncId(), normalizeTime(cloud?.updated_at), localRows[i].id]
      )
    }
    cloudUnclaimed[table] = pair.unclaimedCloud
  }

  // 5. 日期锁表：以云端为准全量覆盖（天然主键，无 sync_id）；本地独有的会在 push 时上传
  for (const table of ['day_attributes', 'month_attributes'] as SyncTable[]) {
    const key = table === 'day_attributes' ? 'date' : 'month'
    for (const row of (cloudData[table] ?? [])) {
      await conn.execute(
        `INSERT OR REPLACE INTO ${table} (${key}, is_locked, updated_at) VALUES ($1, $2, $3)`,
        [row[key], normalizeBool('is_locked', row.is_locked), normalizeTime(row.updated_at)]
      )
    }
  }

  // 6. 拉取云端独有的记录（父表优先；每拉一层父表就重建映射，保证外键转换正确）
  // 重要：对账已把 sync_id 抄回本地所有记录，必须基于对账后的本地库重建映射，
  // 否则 fkCloudToLocal 拿不到父记录映射，会把外键写成 NULL（NOT NULL 约束失败）。
  let pulled = 0
  let workingMaps = await buildParentMaps(conn)
  for (const table of SYNC_ORDER) {
    const rows = cloudUnclaimed[table] ?? []
    if (rows.length === 0) {
      if (table === 'categories' || table === 'subcategories') workingMaps = await buildParentMaps(conn)
      continue
    }
    const cols = TABLE_COLUMNS[table]
    const isLock = LOCK_TABLES.has(table)
    const keyCol = isLock ? (table === 'day_attributes' ? 'date' : 'month') : 'sync_id'
    for (const row of rows) {
      const exists = await conn.select<{ id: number }[]>(
        `SELECT id FROM ${table} WHERE ${keyCol} = $1`, [row[keyCol]]
      )
      if (exists.length) continue
      const values = cols.map((c) => normalizeBool(c, fkCloudToLocal(row[c], c, workingMaps)))
      // 只有 expenses 有 created_at 列；锁表用天然主键，不带 sync_id
      const allCols = [...cols, ...(isLock ? [] : ['sync_id']), 'updated_at', ...(table === 'expenses' ? ['created_at'] : [])]
      const extra = [
        ...(isLock ? [] : [row.sync_id ?? newSyncId()]),
        normalizeTime(row.updated_at),
        ...(table === 'expenses' ? [normalizeTime(row.created_at)] : []),
      ]
      await conn.execute(
        upsertInsertSql(table, allCols, allCols.map((_, i) => `$${i + 1}`).join(', ')),
        [...values, ...extra]
      )
      pulled++
    }
    if (table === 'categories' || table === 'subcategories') workingMaps = await buildParentMaps(conn)
  }

  // 7. 把本地变更推上去（配对成功的 updated_at 已是云端时间，不会被重复推；本地独有的会推）
  const pushed = await pushLocalChanges(conn, workingMaps)
  await setMeta('last_sync_at', nowIso())
  return { pushed, pulled }
}

// ===== 常规 push：本地变更 → 云端 =====

async function pushLocalChanges(conn: DbConnection, maps: Record<'categories' | 'subcategories', ParentMap>): Promise<number> {
  let pushed = 0
  const lastSync = await getMeta('last_sync_at') ?? '1970-01-01T00:00:00.000Z'

  for (const table of SYNC_TABLES) {
    const cols = TABLE_COLUMNS[table]
    const isLock = LOCK_TABLES.has(table)
    // 本地表只有 sync_id / updated_at，没有 deleted_at；已删的记录物理删除了，靠墓碑日志推。
    // 日期锁表用天然主键，没有 sync_id 列，查询时必须排除。
    const selectCols = [...cols, ...(isLock ? [] : ['sync_id']), 'updated_at']
    const rows = await conn.select<Record<string, unknown>[]>(
      `SELECT ${selectCols.join(', ')} FROM ${table} WHERE updated_at > $1 ORDER BY updated_at ASC`,
      [lastSync]
    )

    const onConflict = table === 'day_attributes' ? 'user_id,date'
      : table === 'month_attributes' ? 'user_id,month' : 'sync_id'
    const payloads: Record<string, unknown>[] = []
    for (const row of rows) {
      const payload: Record<string, unknown> = {}
      for (const c of cols) {
        payload[c] = fkLocalToCloud(row[c], c, maps)
      }
      payload.updated_at = row.updated_at
      if (!isLock) payload.sync_id = row.sync_id
      payloads.push(payload)
    }
    // 批量 upsert：一次请求提交整张表，避免逐条请求导致首次同步耗时数分钟
    for (let i = 0; i < payloads.length; i += 500) {
      const batch = payloads.slice(i, i + 500)
      const { error } = await supabase.from(table).upsert(batch, { onConflict })
      if (error) {
        console.error(`[OneLedger] push ${table} 失败:`, error)
        continue
      }
      pushed += batch.length
    }
  }

  // 推送删除墓碑：本地物理删除的记录，云端打 deleted_at 标记
  const deletions = await conn.select<{ id: number; table_name: string; sync_id: string; deleted_at: string }[]>(
    'SELECT id, table_name, sync_id, deleted_at FROM sync_deletions WHERE pushed = 0 ORDER BY id ASC'
  )
  for (const d of deletions) {
    if (!SYNC_TABLES.includes(d.table_name as SyncTable)) continue
    const { error } = await supabase
      .from(d.table_name)
      .update({ deleted_at: d.deleted_at, updated_at: d.deleted_at })
      .eq('sync_id', d.sync_id)
    if (error) {
      console.error(`[OneLedger] push 删除 ${d.table_name} 失败:`, error)
      continue
    }
    await conn.execute('UPDATE sync_deletions SET pushed = 1 WHERE id = $1', [d.id])
    pushed++
  }
  return pushed
}

// ===== 常规 pull：云端变更 → 本地 =====

async function pullCloudChanges(conn: DbConnection, maps: Record<'categories' | 'subcategories', ParentMap>): Promise<number> {
  let pulled = 0
  const lastSync = await getMeta('last_sync_at') ?? '1970-01-01T00:00:00.000Z'

  for (const table of SYNC_ORDER) {
    const rows = await fetchCloudTable(table, lastSync)
    if (rows.length === 0) continue

    for (const row of rows) {
      const isLock = LOCK_TABLES.has(table)
      const keyCol = table === 'day_attributes' ? 'date' : 'month'

      // 找本地对应记录
      const found = await conn.select<Record<string, unknown>[]>(
        isLock
          ? `SELECT updated_at FROM ${table} WHERE ${keyCol} = $1`
          : `SELECT updated_at FROM ${table} WHERE sync_id = $1`,
        [isLock ? row[keyCol] : row.sync_id]
      )
      const localRow = found[0]
      const cloudTime = normalizeTime(row.updated_at)

      // 冲突：云端不比本地新，跳过
      if (localRow && cloudTime <= normalizeTime(localRow.updated_at)) continue

      const cols = TABLE_COLUMNS[table]
      const values = cols.map((c) => normalizeBool(c, fkCloudToLocal(row[c], c, maps)))

      if (isLock) {
        await conn.execute(
          `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}, updated_at) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1})`,
          [...values, cloudTime]
        )
      } else if (row.deleted_at && localRow) {
        // 云端已删 → 本地物理删除（先删会触发墓碑日志，但那条日志会推回云端造成循环；
        // 所以先标记 pushed=1，避免把「同步删除」再推一遍）
        await conn.execute(
          `DELETE FROM ${table} WHERE sync_id = $1`,
          [row.sync_id]
        )
        await conn.execute(
          'UPDATE sync_deletions SET pushed = 1 WHERE table_name = $1 AND sync_id = $2 AND pushed = 0',
          [table, row.sync_id]
        )
      } else if (!row.deleted_at && localRow) {
        // 必须用 $1..$n 命名绑定：Tauri plugin-sql 与 sql.js 都不支持 '?' 位置参数
        const allParams = [...values, cloudTime, row.sync_id]
        const sets = [...cols.map((c, i) => `${c} = $${i + 1}`), `updated_at = $${cols.length + 1}`]
        await conn.execute(
          `UPDATE ${table} SET ${sets.join(', ')} WHERE sync_id = $${cols.length + 2}`,
          allParams
        )
      } else if (!row.deleted_at) {
        const allCols = [...cols, 'sync_id', 'updated_at', ...(table === 'expenses' ? ['created_at'] : [])]
        const placeholders = allCols.map((_, i) => `$${i + 1}`).join(', ')
        const createdAt = table === 'expenses' ? normalizeTime(row.created_at) : null
        await conn.execute(
          upsertInsertSql(table, allCols, placeholders),
          [...values, row.sync_id, cloudTime, ...(table === 'expenses' ? [createdAt] : [])]
        )
      }
      pulled++
    }
  }
  return pulled
}

/** 给本地新记录生成同步字段（database.ts 写操作调用） */
export function newSyncFields(): { sync_id: string; updated_at: string; deleted_at: null } {
  return { sync_id: newSyncId(), updated_at: nowIso(), deleted_at: null }
}

export { nowIso }

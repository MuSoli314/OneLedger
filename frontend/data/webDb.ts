import initSqlJs from 'sql.js'
import type { Database as SqlJsDatabase } from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url'
import { supabase } from './supabase'

/** 与 Tauri SQL 插件相同形状的连接接口，桌面版 / 网页版共用（database.ts 无需感知差异） */
export interface DbConnection {
  execute(
    query: string,
    bindValues?: unknown[]
  ): Promise<{ rowsAffected: number; lastInsertId?: number }>
  select<T = unknown>(query: string, bindValues?: unknown[]): Promise<T>
}

/** 是否运行在 Tauri 桌面环境（浏览器里没有 Tauri 注入的全局对象） */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// ---------- IndexedDB 持久化：网页版数据保存在浏览器本地 ----------
// 每个账号一个独立的 key（sqlite_db_<用户id>），彻底隔离，切账号不会看到别人的账

const IDB_NAME = 'one_ledger'
const IDB_STORE = 'kv'
const DB_KEY_PREFIX = 'sqlite_db'
/** 分库之前所有账号共用的旧键，历史账本都在这里，不能直接删 */
const LEGACY_DB_KEY = 'sqlite_db'

/** 账号专属的本地库键 */
function dbKeyOf(ownerKey: string): string {
  return `${DB_KEY_PREFIX}_${ownerKey}`
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbGet(key: string): Promise<Uint8Array | null> {
  const idb = await openIdb()
  return new Promise((resolve, reject) => {
    const req = idb.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key)
    req.onsuccess = () => resolve((req.result as Uint8Array | undefined) ?? null)
    req.onerror = () => reject(req.error)
  })
}

async function idbSet(key: string, value: Uint8Array): Promise<void> {
  const idb = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/**
 * 判断旧库是否属于当前登录账号，防止把 A 的账搬到 B 名下。
 * 旧库里的 sync_id 反查云端：RLS 只会返回当前账号可见的行，命中即认领成功。
 * 旧库完全没有 sync_id（更早的版本）时，退化为「当前账号云端是否已有账」判断。
 */
export async function legacyDbBelongsToCurrentUser(syncIds: string[]): Promise<boolean> {
  try {
    if (syncIds.length > 0) {
      const { data, error } = await supabase
        .from('expenses')
        .select('sync_id')
        .in('sync_id', syncIds.slice(0, 50))
        .limit(1)
      if (error) return false
      return (data?.length ?? 0) > 0
    }
    const { count, error } = await supabase
      .from('expenses')
      .select('id', { count: 'exact', head: true })
    return !error && (count ?? 0) > 0
  } catch {
    // 离线 / 网络异常时保守不迁移，避免串号；登录后自动同步仍可从云端取回
    return false
  }
}

/**
 * 归属判定的完整入口：先由云端 RLS 自动认领；认不出来时给出账号邮箱让用户确认。
 * 这样既不会把别人的账悄悄搬过来，也不会因为「还没同步过」导致自己的账找不回。
 */
export async function confirmLegacyOwnership(syncIds: string[]): Promise<boolean> {
  if (await legacyDbBelongsToCurrentUser(syncIds)) return true
  try {
    const { data } = await supabase.auth.getUser()
    const email = data.user?.email ?? '当前账号'
    const desc = syncIds.length > 0 ? `${syncIds.length} 条账` : '早期账本'
    return window.confirm(
      `检测到旧账本（${desc}），无法自动确认属于哪个账号。\n\n` +
      `当前登录账号：${email}\n\n` +
      `如果这些账是你这个账号的，点「确定」恢复；\n` +
      `如果不是你的账，请点「取消」，避免串到别的账号。`
    )
  } catch {
    return false
  }
}

/** 从 sql.js 内存库读出 sync_id 样本，供归属校验用 */
function sampleSyncIds(db: SqlJsDatabase): string[] {
  try {
    const result = db.exec("SELECT sync_id FROM expenses WHERE sync_id IS NOT NULL AND sync_id != '' LIMIT 50")
    return (result[0]?.values ?? []).map((row) => String(row[0])).filter(Boolean)
  } catch {
    return []
  }
}

/** 库里「带金额的账」有几条（0 元占位账不算），用来判断新库是否真的有账 */
function countRealExpenses(db: SqlJsDatabase): number {
  try {
    const result = db.exec('SELECT COUNT(*) FROM expenses WHERE amount > 0')
    return Number(result[0]?.values[0]?.[0] ?? 0)
  } catch {
    return 0
  }
}

// ---------- sql.js：在浏览器里运行同一个 SQLite ----------

let sqlitePromise: Promise<SqlJsDatabase> | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let activeDb: SqlJsDatabase | null = null
let activeOwnerKey: string | null = null
let autoSaveInstalled = false

async function getSqlite(ownerKey: string): Promise<SqlJsDatabase> {
  if (!sqlitePromise) {
    sqlitePromise = (async () => {
      const SQL = await initSqlJs({ locateFile: () => wasmUrl })
      let saved = await idbGet(dbKeyOf(ownerKey))

      // 新键里没有「带金额的账」时（哪怕有默认分类 / 0 元占位），尝试从分库前的旧键找回。
      // 只有当旧库确实有更多真实账、且归属校验通过才认领，不影响分库后新记的账。
      if (ownerKey) {
        let newRealCount = 0
        let probe: SqlJsDatabase | null = null
        try {
          if (saved && saved.length) {
            probe = new SQL.Database(saved)
            newRealCount = countRealExpenses(probe)
          }
        } catch {
          newRealCount = 0
        } finally {
          probe?.close()
        }

        const legacy = await idbGet(LEGACY_DB_KEY)
        if (legacy && legacy.length) {
          let legacyRealCount = 0
          let ids: string[] = []
          probe = null
          try {
            probe = new SQL.Database(legacy)
            legacyRealCount = countRealExpenses(probe)
            ids = sampleSyncIds(probe)
          } catch {
            legacyRealCount = 0
            ids = []
          } finally {
            probe?.close()
          }
          // 旧库有账、新库没有（或更少），且归属确认 → 认领旧库
          if (legacyRealCount > newRealCount && await confirmLegacyOwnership(ids)) {
            saved = legacy
            await idbSet(dbKeyOf(ownerKey), legacy)
            console.info(`[OneLedger] 已从旧本地库找回 ${legacyRealCount} 笔历史账`)
          }
        }
      }

      const db = saved && saved.length ? new SQL.Database(saved) : new SQL.Database()
      activeDb = db
      activeOwnerKey = ownerKey
      installAutoSave()
      return db
    })()
  }
  return sqlitePromise
}

/** 把指定账号的 sql.js 内存库导出为字节，写入它的 IndexedDB 键 */
async function saveToIdb(key: string, db: SqlJsDatabase): Promise<void> {
  const bytes = db.export()
  await idbSet(key, bytes)
}

/** 每次写操作后延迟合并保存，避免频繁写入；始终保存当前账号的库 */
function scheduleSave(): void {
  if (!activeDb || !activeOwnerKey) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (activeDb && activeOwnerKey) {
      saveToIdb(dbKeyOf(activeOwnerKey), activeDb).catch((err) => console.error('[OneLedger] 保存数据失败：', err))
    }
  }, 400)
}

/** 全局只注册一次监听；关页 / 切后台时立刻保存当前账号（读当前 active，不固定旧账号） */
function installAutoSave(): void {
  if (autoSaveInstalled) return
  autoSaveInstalled = true
  const flush = () => {
    if (!saveTimer) return
    clearTimeout(saveTimer)
    saveTimer = null
    if (activeDb && activeOwnerKey) {
      saveToIdb(dbKeyOf(activeOwnerKey), activeDb).catch((err) => console.error('[OneLedger] 保存数据失败：', err))
    }
  }
  window.addEventListener('beforeunload', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

/**
 * 切账号 / 退出登录时重置网页版本地库单例。
 * 先把挂起的保存立刻落盘（避免丢数据），再清空单例，下次按新 ownerKey 重建。
 */
export function resetWebDb(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
    if (activeDb && activeOwnerKey) {
      saveToIdb(dbKeyOf(activeOwnerKey), activeDb).catch((err) => console.error('[OneLedger] 保存数据失败：', err))
    }
  }
  sqlitePromise = null
  activeDb = null
  activeOwnerKey = null
}

/** 把 $1、$2… 参数转换成 sql.js 的命名绑定对象（即使参数在 SQL 中乱序出现也能正确对应） */
function toBindObject(params?: unknown[]): Record<string, number | string | null> | undefined {
  if (!params || params.length === 0) return undefined
  const obj: Record<string, number | string | null> = {}
  for (let i = 0; i < params.length; i++) {
    const v = params[i]
    obj[`$${i + 1}`] =
      v === null || typeof v === 'number' || typeof v === 'string'
        ? v
        : typeof v === 'boolean'
          ? v
            ? 1
            : 0
          : String(v)
  }
  return obj
}

/**
 * 创建网页版数据库连接（浏览器内运行 SQLite，数据自动存到 IndexedDB）。
 * ownerKey = 当前登录账号 id，决定用哪个独立库；不同账号互不可见。
 */
export async function createWebDbConnection(ownerKey: string): Promise<DbConnection> {
  const db = await getSqlite(ownerKey)
  return {
    async execute(query, params) {
      const bind = toBindObject(params)
      if (bind) db.run(query, bind)
      else db.run(query)
      let lastInsertId: number | undefined
      if (/^\s*insert\s/i.test(query)) {
        const r = db.exec('SELECT last_insert_rowid() AS id')
        lastInsertId = r[0]?.values[0]?.[0] as number | undefined
      }
      const rowsAffected = db.getRowsModified()
      scheduleSave()
      return { rowsAffected, lastInsertId }
    },
    async select<T>(query: string, params?: unknown[]): Promise<T> {
      const bind = toBindObject(params)
      const stmt = db.prepare(query)
      try {
        if (bind) stmt.bind(bind)
        const rows: unknown[] = []
        while (stmt.step()) rows.push(stmt.getAsObject())
        return rows as T
      } finally {
        stmt.free()
      }
    },
  }
}

// 离线优先 · 本地 SQLite 连接层
//
// 职责：建立本地数据库连接（桌面 tauri-plugin-sql / 网页 sql.js+IndexedDB），
// 维护带同步字段的表结构 + 触发器，记录结构版本号。
//
// 核心设计：用 SQLite 触发器自动维护同步字段，database.ts 的业务 SQL 一行都不用改：
//   - INSERT 后自动填 sync_id（全局唯一码）和 updated_at
//   - UPDATE 后自动刷新 updated_at（冲突判定用）
//   - DELETE 前把 {表名, sync_id, 时间} 记进 sync_deletions（墓碑日志，供同步推删除）
// 本地删除是物理删除，墓碑只在日志表；云端用 deleted_at 字段保留墓碑。

import Database from '@tauri-apps/plugin-sql'
import { supabase } from './supabase'
import { isTauri, createWebDbConnection, resetWebDb, confirmLegacyOwnership, type DbConnection } from './webDb'
import { LOCAL_SCHEMA_VERSION, SYNC_TABLES, TABLE_KEY } from './syncSchema'

let db: DbConnection | null = null
let dbInit: Promise<DbConnection> | null = null
/** 当前连接所属账号 id；账号变化时自动切库，防止串数据 */
let connectedOwner: string | null = null

/** 取当前登录账号 id（直接问 Supabase，不走缓存，确保切换后立刻是新账号） */
async function currentOwnerId(): Promise<string> {
  const { data, error } = await supabase.auth.getUser()
  if (error || !data.user) throw new Error('未登录，请先登录')
  return data.user.id
}

/**
 * 获取本地数据库连接（按账号隔离）。
 * 每次都核对当前账号，账号变了就重置连接——即使上层忘记调 reset，也不会读到旧账号的库。
 */
export async function getDb(): Promise<DbConnection> {
  const owner = await currentOwnerId()
  if (db && connectedOwner !== owner) {
    resetDb()
  }
  if (!db) {
    if (!dbInit) {
      connectedOwner = owner
      dbInit = connectDb(owner)
    }
    return dbInit
  }
  return db
}

/** 重置连接（退出登录 / 切换账号时调用） */
export function resetDb(): void {
  db = null
  dbInit = null
  connectedOwner = null
  resetWebDb()
}

async function connectDb(owner: string, retries = 2): Promise<DbConnection> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      // 桌面版一个账号一个 db 文件；网页版一个账号一个 IndexedDB 键
      let conn: DbConnection
      if (isTauri()) {
        conn = await Database.load(`sqlite:one_ledger_${owner}.db`)
        await ensureSchema(conn)
        await migrateDesktopLegacy(conn)
      } else {
        conn = await createWebDbConnection(owner)
        await ensureSchema(conn)
      }
      db = conn
      return conn
    } catch (err) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300))
      } else {
        dbInit = null
        throw err
      }
    }
  }
  throw new Error('本地数据库连接失败')
}

/**
 * 桌面版：把分库之前的 one_ledger.db 安全找回。
 * 只读新库为空时才尝试；旧库的 sync_id 必须能在云端对上当前账号才搬，否则绝不碰。
 */
async function migrateDesktopLegacy(conn: DbConnection): Promise<void> {
  try {
    // 用「带金额的账」判断，0 元占位账不算——否则老账一直找不回来
    const existing = await conn.select<{ cnt: number }[]>('SELECT COUNT(*) AS cnt FROM expenses WHERE amount > 0')
    const newRealCount = existing[0]?.cnt ?? 0

    const legacy = await Database.load('sqlite:one_ledger.db')
    // 老文件不存在时会被插件建成空文件：先确认里面真的有账，避免对全新用户误弹确认窗
    let legacyCount = 0
    try {
      const cnt = await legacy.select<{ cnt: number }[]>('SELECT COUNT(*) AS cnt FROM expenses WHERE amount > 0')
      legacyCount = cnt[0]?.cnt ?? 0
    } catch {
      return // 老库连表都没有，不是历史账本
    }
    if (legacyCount === 0 || legacyCount <= newRealCount) return

    const idRows = await legacy.select<{ sync_id: string }[]>(
      "SELECT sync_id FROM expenses WHERE sync_id IS NOT NULL AND sync_id != '' LIMIT 50"
    )
    const ids = idRows.map((r) => r.sync_id).filter(Boolean)
    if (!(await confirmLegacyOwnership(ids))) return

    const tables = [...SYNC_TABLES, 'holidays', 'holiday_years', 'sync_deletions']
    for (const table of tables) {
      let rows: Record<string, unknown>[]
      try {
        rows = await legacy.select<Record<string, unknown>[]>(`SELECT * FROM ${table}`)
      } catch {
        continue // 旧库里没这张表就跳过
      }
      for (const row of rows) {
        const keys = Object.keys(row)
        if (keys.length === 0) continue
        const cols = keys.map((k) => `"${k}"`).join(', ')
        const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ')
        const values = keys.map((k) => {
          const v = row[k]
          return v === null || typeof v === 'number' || typeof v === 'string' ? v : String(v)
        })
        await conn.execute(`INSERT OR IGNORE INTO ${table} (${cols}) VALUES (${placeholders})`, values)
      }
    }
    console.info('[OneLedger] 已从旧本地文件找回当前账号的历史账本')
  } catch (err) {
    console.warn('[OneLedger] 旧库迁移跳过：', err)
  }
}

// ============================================================
// 建表：结构与旧版完全一致，只是每张业务表多了 sync_id / updated_at
// ============================================================
async function ensureSchema(conn: DbConnection): Promise<void> {
  await conn.execute(`CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_id TEXT UNIQUE,
    amount REAL NOT NULL,
    category_l1 TEXT NOT NULL,
    category_l2 TEXT NOT NULL,
    date TEXT NOT NULL,
    note TEXT DEFAULT "",
    payment_method TEXT DEFAULT "",
    type TEXT DEFAULT "expense",
    is_non_daily INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT "",
    UNIQUE (sync_id)
  )`)
  await safeAddColumn(conn, 'expenses', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'expenses', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    icon TEXT NOT NULL DEFAULT "📂",
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_default INTEGER NOT NULL DEFAULT 1
  )`)
  await safeAddColumn(conn, 'categories', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'categories', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS subcategories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    default_note TEXT DEFAULT "",
    default_payment_method TEXT DEFAULT "",
    default_amount REAL DEFAULT 0,
    default_type TEXT DEFAULT "expense",
    default_is_non_daily INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
  )`)
  await safeAddColumn(conn, 'subcategories', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'subcategories', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS subcategory_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subcategory_id INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    conditions TEXT NOT NULL DEFAULT "[]",
    amount REAL NOT NULL DEFAULT 0,
    FOREIGN KEY (subcategory_id) REFERENCES subcategories(id) ON DELETE CASCADE
  )`)
  await safeAddColumn(conn, 'subcategory_rules', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'subcategory_rules', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS budgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL UNIQUE,
    amount REAL NOT NULL DEFAULT 0
  )`)
  await safeAddColumn(conn, 'budgets', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'budgets', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS payment_methods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    icon TEXT NOT NULL DEFAULT "💳",
    sort_order INTEGER NOT NULL DEFAULT 0
  )`)
  await safeAddColumn(conn, 'payment_methods', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'payment_methods', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS tx_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT "💰",
    category TEXT NOT NULL DEFAULT "expense",
    sort_order INTEGER NOT NULL DEFAULT 0
  )`)
  await safeAddColumn(conn, 'tx_types', 'sync_id', 'TEXT')
  await safeAddColumn(conn, 'tx_types', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS day_attributes (
    date TEXT PRIMARY KEY,
    is_locked INTEGER NOT NULL DEFAULT 0
  )`)
  await safeAddColumn(conn, 'day_attributes', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  await conn.execute(`CREATE TABLE IF NOT EXISTS month_attributes (
    month TEXT PRIMARY KEY,
    is_locked INTEGER NOT NULL DEFAULT 0
  )`)
  await safeAddColumn(conn, 'month_attributes', 'updated_at', 'TEXT NOT NULL DEFAULT ""')

  // 节假日表（本地缓存，不参与账号同步）
  await conn.execute(`CREATE TABLE IF NOT EXISTS holidays (
    date TEXT PRIMARY KEY,
    year INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT "",
    is_off_day INTEGER NOT NULL DEFAULT 0
  )`)
  await conn.execute(`CREATE TABLE IF NOT EXISTS holiday_years (
    year INTEGER PRIMARY KEY,
    ready INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT "",
    fetched_at TEXT,
    last_checked_at TEXT
  )`)

  // 同步元数据 + 删除墓碑日志
  await conn.execute(`CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`)
  await conn.execute(`CREATE TABLE IF NOT EXISTS sync_deletions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT NOT NULL,
    sync_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    pushed INTEGER NOT NULL DEFAULT 0
  )`)

  // sync_id 唯一索引（兼容旧库：列是后加的，用索引而非列约束保证唯一）
  for (const t of ['expenses', 'categories', 'subcategories', 'subcategory_rules', 'budgets', 'payment_methods', 'tx_types']) {
    await conn.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_sync_id ON ${t}(sync_id)`)
  }

  await setMetaOn(conn, 'schema_version', String(LOCAL_SCHEMA_VERSION))
  await installTriggers(conn)
}

/** 生成 UUID 的 SQL 表达式（触发器用，不依赖 JS） */
const UUID_SQL = `lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(6)))`
/** 当前 UTC 时间的 ISO 字符串（触发器用） */
const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

/** 安装同步触发器：INSERT 填 sync_id/updated_at，UPDATE 刷新时间，DELETE 记墓碑 */
async function installTriggers(conn: DbConnection): Promise<void> {
  for (const table of SYNC_TABLES) {
    const meta = TABLE_KEY[table]
    const hasSyncId = meta.kind === 'sync_id'
    // INSERT 后填同步字段（只在字段为空时填，首次拉取带入的 sync_id 不被覆盖）
    await conn.execute(`CREATE TRIGGER IF NOT EXISTS ${table}_sync_insert AFTER INSERT ON ${table}
      WHEN NEW.updated_at IS NULL OR NEW.updated_at = ''
      BEGIN
        UPDATE ${table} SET ${hasSyncId ? `sync_id = COALESCE(NULLIF(sync_id, ''), ${UUID_SQL}), ` : ''}updated_at = ${NOW_SQL} WHERE rowid = NEW.rowid;
      END`)
    // UPDATE 后刷新时间（避免递归：仅当调用方没显式给新时间时）
    await conn.execute(`CREATE TRIGGER IF NOT EXISTS ${table}_sync_update AFTER UPDATE ON ${table}
      WHEN NEW.updated_at = OLD.updated_at
      BEGIN
        UPDATE ${table} SET updated_at = ${NOW_SQL} WHERE rowid = NEW.rowid;
      END`)
    // DELETE 前记墓碑（日期锁表用天然键，记录 key 值）
    const keyExpr = hasSyncId ? 'OLD.sync_id' : `OLD.${meta.columns?.[0] ?? 'date'}`
    await conn.execute(`CREATE TRIGGER IF NOT EXISTS ${table}_sync_delete BEFORE DELETE ON ${table}
      BEGIN
        INSERT INTO sync_deletions (table_name, sync_id, deleted_at) VALUES ('${table}', ${keyExpr}, ${NOW_SQL});
      END`)
  }
}


/** 安全加列：列已存在则忽略（兼容老库） */
async function safeAddColumn(conn: DbConnection, table: string, column: string, def: string): Promise<void> {
  try {
    await conn.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`)
  } catch {
    // 列已存在，忽略
  }
}

/** 读元数据 */
export async function getMeta(key: string): Promise<string | null> {
  const conn = await getDb()
  const rows = await conn.select<{ value: string }[]>('SELECT value FROM sync_meta WHERE key = $1', [key])
  return rows[0]?.value ?? null
}

/** 写元数据 */
export async function setMeta(key: string, value: string): Promise<void> {
  const conn = await getDb()
  await setMetaOn(conn, key, value)
}

async function setMetaOn(conn: DbConnection, key: string, value: string): Promise<void> {
  await conn.execute(
    'INSERT INTO sync_meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value]
  )
}

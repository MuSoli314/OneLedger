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
import { isTauri, createWebDbConnection, type DbConnection } from './webDb'
import { LOCAL_SCHEMA_VERSION, SYNC_TABLES, TABLE_KEY } from './syncSchema'

let db: DbConnection | null = null
let dbInit: Promise<DbConnection> | null = null

/** 获取本地数据库连接（单例） */
export async function getDb(): Promise<DbConnection> {
  if (db) return db
  if (!dbInit) dbInit = connectDb()
  return dbInit
}

/** 重置连接（退出登录时调用） */
export function resetDb(): void {
  db = null
  dbInit = null
}

async function connectDb(retries = 2): Promise<DbConnection> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const conn: DbConnection = isTauri()
        ? await Database.load('sqlite:one_ledger.db')
        : await createWebDbConnection()
      await ensureSchema(conn)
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

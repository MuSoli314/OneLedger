// 团队 / 家庭记账（共享账单空间）云端数据层
//
// 与 database.ts 的分工：
// - database.ts 管本地 SQLite 的个人账（离线优先）；
// - 本文件只走 Supabase 云端：空间 / 成员 / 日志的读写都在云端，
//   空间内账目也从云端 expenses 按「成员 + 日期范围」读（RLS 负责放行）。
//
// 关键约束：
// - 账目归属永远是记账人自己；这里绝不提供改 / 删他人账的接口。
// - 成员必须先点顶部「同步」把自己的账推上云，别人才能看到——这是本地优先架构的自然结果。
// - 统计口径与现有应用一致：只算支出类，且不按全局 code 判断（各账号自定义 code 会撞车）。

import { supabase } from './supabase'
import { getUserId } from './supabaseDb'
import type {
  BillSpace, BillMember, BillRole, SpaceExpense, ChangeLogEntry,
} from './types'

const SPACE_COLS = 'id, name, date_start, date_end, created_by, created_at'
const MEMBER_COLS = 'id, bill_id, user_id, email, role, can_view_others, status, invited_at, accepted_at'

/** 当前登录用户的邮箱（用于认领发给自己的邀请） */
async function currentEmail(): Promise<string> {
  const { data, error } = await supabase.auth.getUser()
  if (error || !data.user?.email) throw new Error('未登录或账号没有邮箱')
  return data.user.email.toLowerCase()
}

// ===== 空间 =====

/** 我参与的空间（含待接受邀请；接受/拒绝由 status 区分） */
export async function listMySpaces(): Promise<BillSpace[]> {
  const uid = await getUserId()
  const { data, error } = await supabase
    .from('bill_spaces')
    .select(SPACE_COLS)
    .order('date_start', { ascending: false })
  if (error) throw error
  if (!data?.length) return []

  // 只对「我在这空间有成员行」的空间放行，避免拿到无关空间（RLS 已挡，这里再收一层）
  const ids = data.map((r) => r.id as string)
  const { data: mines } = await supabase
    .from('bill_members')
    .select('bill_id')
    .in('bill_id', ids)
    .or(`user_id.eq.${uid},email.eq.${await currentEmail()}`)
  const allowed = new Set((mines ?? []).map((m) => m.bill_id as string))
  return (data as unknown as BillSpace[]).filter((s) => allowed.has(s.id))
}

/** 创建账单空间：创建者同时成为 admin，accepted */
export async function createSpace(name: string, dateStart: string, dateEnd: string): Promise<BillSpace> {
  if (!name.trim()) throw new Error('请填写账单名称')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStart) || !/^\d{4}-\d{2}-\d{2}$/.test(dateEnd)) {
    throw new Error('日期格式应为 YYYY-MM-DD')
  }
  if (dateStart > dateEnd) throw new Error('开始日期不能晚于结束日期')
  const uid = await getUserId()
  const { data, error } = await supabase
    .from('bill_spaces')
    .insert({ name: name.trim(), date_start: dateStart, date_end: dateEnd, created_by: uid })
    .select(SPACE_COLS)
    .single()
  if (error) throw error
  const space = data as unknown as BillSpace

  // 创建者成员行：RLS 用 created_by 放行这条插入
  const { error: mErr } = await supabase.from('bill_members').insert({
    bill_id: space.id,
    user_id: uid,
    email: await currentEmail(),
    role: 'admin',
    can_view_others: true,
    status: 'accepted',
    accepted_at: new Date().toISOString(),
  })
  if (mErr) {
    // 成员行建失败则回滚空间，避免留下没有成员的空间
    await supabase.from('bill_spaces').delete().eq('id', space.id)
    throw mErr
  }
  return space
}

/** 解散空间（仅创建者；RLS 硬拦截） */
export async function deleteSpace(billId: string): Promise<void> {
  const { error } = await supabase.from('bill_spaces').delete().eq('id', billId)
  if (error) throw error
}

/** 修改空间名称 / 日期范围（仅创建者） */
export async function updateSpace(billId: string, patch: { name?: string; date_start?: string; date_end?: string }): Promise<void> {
  const { error } = await supabase.from('bill_spaces').update(patch).eq('id', billId)
  if (error) throw error
}

// ===== 成员 =====

/** 空间的成员列表（含 invited / rejected，便于管理） */
export async function listMembers(billId: string): Promise<BillMember[]> {
  const { data, error } = await supabase
    .from('bill_members')
    .select(MEMBER_COLS)
    .eq('bill_id', billId)
    .order('invited_at', { ascending: true })
  if (error) throw error
  return (data ?? []) as unknown as BillMember[]
}

/** 我收到的待处理邀请（含空间详情，按邮箱认领） */
export async function listMyInvitations(): Promise<{ member: BillMember; space: BillSpace }[]> {
  const email = await currentEmail()
  const { data, error } = await supabase
    .from('bill_members')
    .select(`${MEMBER_COLS}, bill_spaces ( ${SPACE_COLS} )`)
    .eq('email', email)
    .eq('status', 'invited')
    .is('user_id', null)
  if (error) throw error
  return (data ?? []).map((row) => {
    const r = row as Record<string, unknown>
    return { member: r as unknown as BillMember, space: r.bill_spaces as unknown as BillSpace }
  })
}

/** 邀请成员（仅 admin / 管理员；RLS 硬拦截） */
export async function inviteMember(
  billId: string, email: string, role: BillRole, canViewOthers: boolean
): Promise<BillMember> {
  const normalized = email.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error('邮箱格式不正确')
  const { data, error } = await supabase.from('bill_members').insert({
    bill_id: billId,
    email: normalized,
    role,
    can_view_others: canViewOthers,
    status: 'invited',
  }).select(MEMBER_COLS).single()
  if (error) {
    if (/duplicate|unique/i.test(error.message)) throw new Error('这个邮箱已经在该空间的成员名单里')
    throw error
  }
  return data as unknown as BillMember
}

/** 接受邀请：把邀请行绑到自己的账号（按邮箱认领） */
export async function acceptInvitation(memberId: string): Promise<void> {
  const uid = await getUserId()
  const { error } = await supabase.from('bill_members').update({
    user_id: uid, status: 'accepted', accepted_at: new Date().toISOString(),
  }).eq('id', memberId).eq('status', 'invited').is('user_id', null)
  if (error) throw error
}

/** 拒绝邀请：记为 rejected，仍保留行（便于 admin 看到状态） */
export async function rejectInvitation(memberId: string): Promise<void> {
  const { error } = await supabase.from('bill_members').update({ status: 'rejected' })
    .eq('id', memberId).eq('status', 'invited').is('user_id', null)
  if (error) throw error
}

/** 改可见性（admin / 管理员；决策 2：加入后仍可改，即时生效） */
export async function setMemberVisibility(memberId: string, canViewOthers: boolean): Promise<void> {
  const { error } = await supabase.from('bill_members').update({ can_view_others: canViewOthers }).eq('id', memberId)
  if (error) throw error
}

/** 改角色（仅 admin） */
export async function setMemberRole(memberId: string, role: BillRole): Promise<void> {
  const { error } = await supabase.from('bill_members').update({ role }).eq('id', memberId)
  if (error) throw error
}

/** 移除成员（admin 可移除任意；管理员只能移除普通成员；RLS 硬拦截） */
export async function removeMember(memberId: string): Promise<void> {
  const { error } = await supabase.from('bill_members').delete().eq('id', memberId)
  if (error) throw error
}

/** 退出空间（成员自己删自己那行） */
export async function leaveSpace(billId: string): Promise<void> {
  const uid = await getUserId()
  const { error } = await supabase.from('bill_members').delete().eq('bill_id', billId).eq('user_id', uid)
  if (error) throw error
}

// ===== 空间内账目（云端读，RLS 放行） =====

/** 空间内已接受的成员 user_id 列表 */
async function acceptedMemberIds(billId: string): Promise<string[]> {
  const { data, error } = await supabase.from('bill_members')
    .select('user_id').eq('bill_id', billId).eq('status', 'accepted')
  if (error) throw error
  return (data ?? []).map((r) => r.user_id as string).filter(Boolean)
}

/**
 * 空间内账目：按成员 + 日期范围从云端读。
 * 可见=否的成员，RLS 只会放行自己的账（即使 SQL 里 in 了所有人）。
 */
export async function listSpaceExpenses(space: BillSpace): Promise<SpaceExpense[]> {
  const memberIds = await acceptedMemberIds(space.id)
  if (memberIds.length === 0) return []
  const { data, error } = await supabase.from('expenses')
    .select('id, amount, category_l1, category_l2, date, note, payment_method, type, is_non_daily, created_at, user_id, sync_id, deleted_at')
    .in('user_id', memberIds)
    .gte('date', space.date_start)
    .lte('date', space.date_end)
    .is('deleted_at', null)
    .order('date', { ascending: false })
  if (error) throw error
  return (data ?? []).map((r) => {
    const row = r as Record<string, unknown>
    return {
      id: row.id as number,
      amount: row.amount as number,
      category_l1: row.category_l1 as string,
      category_l2: row.category_l2 as string,
      date: row.date as string,
      note: (row.note as string) ?? '',
      payment_method: (row.payment_method as string) ?? '',
      type: row.type as string,
      is_non_daily: Boolean(row.is_non_daily),
      created_at: row.created_at as string,
      owner_id: row.user_id as string,
    }
  })
}

/**
 * 空间内「支出」口径所需的所有者 → 支出 code 映射。
 * 按 owner 分别取 tx_types，避免自定义 code t_<id> 跨账号撞车。
 * RLS 只放行同空间可见成员能读的 tx_types；可见=否时只会拿到自己的。
 */
export async function expenseCodesByOwner(billId: string): Promise<Map<string, Set<string>>> {
  const memberIds = await acceptedMemberIds(billId)
  const result = new Map<string, Set<string>>()
  if (memberIds.length === 0) return result
  const { data, error } = await supabase.from('tx_types')
    .select('user_id, code, category').in('user_id', memberIds)
  if (error) throw error
  for (const row of (data ?? []) as unknown as { user_id: string; code: string; category: string }[]) {
    if (row.category !== 'expense') continue
    let set = result.get(row.user_id)
    if (!set) { set = new Set(); result.set(row.user_id, set) }
    set.add(row.code)
  }
  return result
}

/** 某条账是否计入支出（按该账 owner 自己的 tx_types 判断） */
export function isExpenseOf(expense: SpaceExpense, codes: Map<string, Set<string>>): boolean {
  const set = codes.get(expense.owner_id)
  if (!set) return false
  return set.has(expense.type)
}

// ===== 操作日志（服务端分页） =====

/** 日志分页结果：rows 为当前页数据，total 为满足条件的总条数（RLS 已过滤） */
export interface ChangeLogPage {
  rows: ChangeLogEntry[]
  total: number
}
/** 日志默认每页条数 */
export const CHANGE_LOG_PAGE_SIZE = 10

/**
 * 个人操作日志：只读当前登录账号自己写下的账目变更（RLS 本人全见）。
 * 服务端分页：range 只取当前页；count:'exact' 返回总数（不受页大小限制）。
 */
export async function listMyChangeLog(page = 1, pageSize = CHANGE_LOG_PAGE_SIZE): Promise<ChangeLogPage> {
  const uid = await getUserId()
  const from = Math.max(0, (page - 1) * pageSize)
  const { data, error, count } = await supabase.from('change_log')
    .select('id, user_id, action, target_sync_id, summary, created_at', { count: 'exact' })
    .eq('user_id', uid)
    .order('created_at', { ascending: false })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { rows: (data ?? []) as unknown as ChangeLogEntry[], total: count ?? 0 }
}

/**
 * 空间内日志：按成员 + 时间倒序读（RLS 按可见性放行摘要）。
 * 服务端分页，口径同上；总数只统计当前用户可见的日志。
 */
export async function listChangeLog(
  billId: string, page = 1, pageSize = CHANGE_LOG_PAGE_SIZE,
): Promise<ChangeLogPage> {
  const memberIds = await acceptedMemberIds(billId)
  if (memberIds.length === 0) return { rows: [], total: 0 }
  const from = Math.max(0, (page - 1) * pageSize)
  const { data, error, count } = await supabase.from('change_log')
    .select('id, user_id, action, target_sync_id, summary, created_at', { count: 'exact' })
    .in('user_id', memberIds)
    .order('created_at', { ascending: false })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { rows: (data ?? []) as unknown as ChangeLogEntry[], total: count ?? 0 }
}

/**
 * 记录一条账目变更日志（由 database.ts 的写操作调用）。
 * 日志只写云端、只追加；离线记账时静默跳过，不阻塞本地写入。
 * 不记备注原文，防止日志绕过可见性泄露隐私。
 */
export async function appendChangeLog(
  action: 'insert' | 'update' | 'delete',
  targetSyncId: string,
  summary: string,
): Promise<void> {
  try {
    const uid = await getUserId()
    const { error } = await supabase.from('change_log').insert({
      user_id: uid, action, target_sync_id: targetSyncId, summary,
    })
    if (error) console.warn('[OneLedger] 操作日志写入失败（不影响记账）:', error.message)
  } catch (err) {
    // 离线 / 未登录：日志跳过，本地记账照常
    console.warn('[OneLedger] 操作日志跳过:', err)
  }
}

import { useCallback, useEffect, useState } from 'react'
import type { BillRole, BillSpace } from '../data/types'
import {
  acceptInvitation, createSpace, deleteSpace, leaveSpace, listMyInvitations,
  listMySpaces, rejectInvitation, updateSpace,
} from '../data/billSpaces'
import MemberManager from '../components/MemberManager'
import SpaceDataView from '../components/SpaceDataView'

/** 默认日期范围：当月 1 号 ~ 当月最后一天 */
function currentMonthRange(): { start: string; end: string } {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const last = new Date(y, now.getMonth() + 1, 0).getDate()
  return { start: `${y}-${m}-01`, end: `${y}-${m}-${String(last).padStart(2, '0')}` }
}

interface InvitationView {
  memberId: string
  space: BillSpace
}

export default function BillSpacesPage() {
  const [spaces, setSpaces] = useState<BillSpace[]>([])
  const [myRoleBySpace, setMyRoleBySpace] = useState<Record<string, BillRole>>({})
  const [invitations, setInvitations] = useState<InvitationView[]>([])
  const [selected, setSelected] = useState<BillSpace | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // 创建表单
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newStart, setNewStart] = useState(currentMonthRange().start)
  const [newEnd, setNewEnd] = useState(currentMonthRange().end)

  // 编辑日期范围（inline）
  const [editingRange, setEditingRange] = useState(false)
  const [editStart, setEditStart] = useState('')
  const [editEnd, setEditEnd] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [list, invites] = await Promise.all([listMySpaces(), listMyInvitations()])
      setSpaces(list)
      setInvitations(invites.map((i) => ({ memberId: i.member.id, space: i.space })))
      // 我的角色：从成员表里按当前账号取（用邀请列表接口拿不到 accepted 行，这里补一处查询）
      const { supabase } = await import('../data/supabase')
      const { getUserId } = await import('../data/supabaseDb')
      const uid = await getUserId()
      const { data } = await supabase.from('bill_members').select('bill_id, role')
        .eq('user_id', uid).eq('status', 'accepted')
      const roles: Record<string, BillRole> = {}
      for (const r of (data ?? []) as { bill_id: string; role: BillRole }[]) roles[r.bill_id] = r.role
      setMyRoleBySpace(roles)
      // 选中项若被移除 / 解散，回到列表（用函数式更新，不引入 selected 依赖）
      setSelected((cur) => (cur && !list.some((s) => s.id === cur.id) ? null : cur))
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载账单空间失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load]) // 首次加载；后续操作后手动 reload

  const handleCreate = async () => {
    setBusy(true)
    setError('')
    try {
      const space = await createSpace(newName, newStart, newEnd)
      setShowCreate(false)
      setNewName('')
      setSelected(space)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  const handleAccept = async (inv: InvitationView) => {
    setBusy(true)
    setError('')
    try {
      await acceptInvitation(inv.memberId)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '接受邀请失败')
    } finally {
      setBusy(false)
    }
  }

  const handleReject = async (inv: InvitationView) => {
    setBusy(true)
    setError('')
    try {
      await rejectInvitation(inv.memberId)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '拒绝邀请失败')
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteSpace = async () => {
    if (!selected) return
    if (!window.confirm(`确定解散「${selected.name}」吗？所有成员都将失去该空间的访问权，账目本身不会删除。`)) return
    setBusy(true)
    try {
      await deleteSpace(selected.id)
      setSelected(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '解散失败')
    } finally {
      setBusy(false)
    }
  }

  const handleLeave = async () => {
    if (!selected) return
    if (!window.confirm(`确定退出「${selected.name}」吗？退出后你将看不到这个空间里其他人的账。`)) return
    setBusy(true)
    try {
      await leaveSpace(selected.id)
      setSelected(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '退出失败')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveRange = async () => {
    if (!selected) return
    setBusy(true)
    try {
      await updateSpace(selected.id, { date_start: editStart, date_end: editEnd })
      setEditingRange(false)
      setSelected({ ...selected, date_start: editStart, date_end: editEnd })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改日期范围失败')
    } finally {
      setBusy(false)
    }
  }

  // ===== 空间详情 =====
  if (selected) {
    const role = myRoleBySpace[selected.id] ?? 'member'
    const isAdmin = role === 'admin'
    return (
      <div className="space-y-5">
        <div className="flex items-center gap-3">
          <button
            onClick={() => { setSelected(null); void load() }}
            className="text-sm text-slate-500 hover:text-primary transition-colors"
          >
            ← 返回列表
          </button>
          <h2 className="text-xl font-bold text-slate-800">{selected.name}</h2>
          <span className="text-xs px-2 py-0.5 rounded bg-indigo-50 text-indigo-700">
            {role === 'admin' ? '创建者' : role === 'manager' ? '管理员' : '普通用户'}
          </span>
        </div>

        {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

        {/* 日期范围（创建者可改） */}
        <div className="rounded-xl border border-slate-100 bg-white px-4 py-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-slate-500">账单日期范围：</span>
            {editingRange ? (
              <>
                <input type="date" value={editStart} onChange={(e) => setEditStart(e.target.value)} className="text-sm px-2 py-1 rounded border border-slate-200" />
                <span className="text-slate-400">~</span>
                <input type="date" value={editEnd} onChange={(e) => setEditEnd(e.target.value)} className="text-sm px-2 py-1 rounded border border-slate-200" />
                <button onClick={() => void handleSaveRange()} disabled={busy} className="text-xs px-3 py-1 rounded bg-primary text-white disabled:opacity-50">保存</button>
                <button onClick={() => setEditingRange(false)} className="text-xs px-2 py-1 text-slate-500">取消</button>
              </>
            ) : (
              <>
                <span className="text-sm text-slate-700">{selected.date_start} ~ {selected.date_end}</span>
                {isAdmin && (
                  <button
                    onClick={() => { setEditStart(selected.date_start); setEditEnd(selected.date_end); setEditingRange(true) }}
                    className="text-xs text-slate-400 hover:text-primary"
                  >
                    修改
                  </button>
                )}
              </>
            )}
            <div className="ml-auto flex items-center gap-3">
              {isAdmin && (
                <button onClick={() => void handleDeleteSpace()} disabled={busy} className="text-xs text-slate-400 hover:text-red-600">解散空间</button>
              )}
              {!isAdmin && (
                <button onClick={() => void handleLeave()} disabled={busy} className="text-xs text-slate-400 hover:text-red-600">退出空间</button>
              )}
            </div>
          </div>
        </div>

        {/* 成员管理 */}
        <section>
          <h3 className="text-sm font-semibold text-slate-700 mb-2">成员</h3>
          <MemberManager billId={selected.id} myRole={role} />
        </section>

        {/* 账目 / 统计 / 日志 */}
        <section>
          <h3 className="text-sm font-semibold text-slate-700 mb-2">账目与统计</h3>
          <SpaceDataView space={selected} />
        </section>
      </div>
    )
  }

  // ===== 列表页 =====
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-slate-800">账单空间</h2>
          <p className="text-xs text-slate-500 mt-1">各自记账，按日期范围共享给团队 / 家庭查看</p>
        </div>
        <button
          onClick={() => setShowCreate((v) => !v)}
          className="px-4 py-2 text-sm rounded-lg bg-primary text-white hover:bg-primary-dark transition-colors"
        >
          {showCreate ? '取消' : '＋ 新建账单'}
        </button>
      </div>

      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* 创建表单 */}
      {showCreate && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 space-y-3">
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-600 w-16">名称</label>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="例如：12月账单"
              className="flex-1 px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white focus:outline-none focus:border-primary"
            />
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="text-xs text-slate-600 w-16">日期范围</label>
            <input type="date" value={newStart} onChange={(e) => setNewStart(e.target.value)} className="text-sm px-2 py-1.5 rounded-lg border border-slate-200 bg-white" />
            <span className="text-slate-400">~</span>
            <input type="date" value={newEnd} onChange={(e) => setNewEnd(e.target.value)} className="text-sm px-2 py-1.5 rounded-lg border border-slate-200 bg-white" />
            <button
              onClick={() => void handleCreate()}
              disabled={busy}
              className="ml-auto px-4 py-1.5 text-sm rounded-lg bg-primary text-white hover:bg-primary-dark disabled:opacity-50"
            >
              {busy ? '创建中…' : '创建'}
            </button>
          </div>
          <p className="text-xs text-slate-400">创建者自动成为 admin，可邀请成员、设定角色与可见性。</p>
        </div>
      )}

      {/* 待处理邀请 */}
      {invitations.length > 0 && (
        <section>
          <h3 className="text-sm font-semibold text-slate-700 mb-2">待处理的邀请（{invitations.length}）</h3>
          <div className="space-y-2">
            {invitations.map((inv) => (
              <div key={inv.memberId} className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-slate-800 truncate">{inv.space.name}</div>
                  <div className="text-xs text-slate-500">{inv.space.date_start} ~ {inv.space.date_end}</div>
                </div>
                <button
                  onClick={() => void handleReject(inv)}
                  disabled={busy}
                  className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-white disabled:opacity-50"
                >
                  拒绝
                </button>
                <button
                  onClick={() => void handleAccept(inv)}
                  disabled={busy}
                  className="text-xs px-3 py-1.5 rounded-lg bg-primary text-white hover:bg-primary-dark disabled:opacity-50"
                >
                  同意加入
                </button>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-400">同意后，你账本中日期落在范围内的账会自动纳入该空间。</p>
        </section>
      )}

      {/* 我的空间 */}
      <section>
        <h3 className="text-sm font-semibold text-slate-700 mb-2">我参与的空间（{spaces.length}）</h3>
        {loading ? (
          <div className="px-4 py-10 text-center text-sm text-slate-400">加载中…</div>
        ) : spaces.length === 0 ? (
          <div className="rounded-xl border border-slate-100 bg-white px-4 py-12 text-center">
            <div className="text-3xl mb-2">📒</div>
            <div className="text-sm text-slate-500">还没有账单空间，点右上角「新建账单」开始</div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {spaces.map((s) => (
              <button
                key={s.id}
                onClick={() => setSelected(s)}
                className="text-left rounded-xl border border-slate-100 bg-white p-4 hover:border-primary hover:shadow-sm transition-all"
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-slate-800">{s.name}</span>
                  <span className="text-xs px-2 py-0.5 rounded bg-slate-100 text-slate-500">
                    {myRoleBySpace[s.id] === 'admin' ? '创建者' : myRoleBySpace[s.id] === 'manager' ? '管理员' : '成员'}
                  </span>
                </div>
                <div className="text-xs text-slate-400 mt-2">{s.date_start} ~ {s.date_end}</div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

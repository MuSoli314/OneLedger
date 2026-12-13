import { useCallback, useEffect, useState } from 'react'
import type { BillMember, BillRole } from '../data/types'
import {
  inviteMember, listMembers, removeMember, setMemberRole, setMemberVisibility,
} from '../data/billSpaces'

const ROLE_LABEL: Record<BillRole, string> = {
  admin: '创建者',
  manager: '管理员',
  member: '普通用户',
}
const STATUS_LABEL: Record<string, string> = {
  invited: '待接受',
  accepted: '已加入',
  rejected: '已拒绝',
}

/** 成员管理：邀请（角色 + 可见性）、成员列表、改可见性 / 角色、移除 */
export default function MemberManager({
  billId, myRole, onChanged,
}: {
  billId: string
  myRole: BillRole
  onChanged?: () => void
}) {
  const [members, setMembers] = useState<BillMember[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<BillRole>('member')
  const [canView, setCanView] = useState(true)
  const [busy, setBusy] = useState(false)

  const canManage = myRole === 'admin' || myRole === 'manager'

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setMembers(await listMembers(billId))
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载成员失败')
    } finally {
      setLoading(false)
    }
  }, [billId])

  useEffect(() => { void load() }, [load])

  const notifyChanged = () => {
    void load()
    onChanged?.()
  }

  const handleInvite = async () => {
    if (!email.trim()) { setError('请输入邮箱'); return }
    setBusy(true)
    setError('')
    try {
      await inviteMember(billId, email, role, canView)
      setEmail('')
      notifyChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : '邀请失败')
    } finally {
      setBusy(false)
    }
  }

  const handleVisibility = async (m: BillMember, next: boolean) => {
    setError('')
    try {
      await setMemberVisibility(m.id, next)
      notifyChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改可见性失败')
    }
  }

  const handleRole = async (m: BillMember, next: BillRole) => {
    setError('')
    try {
      await setMemberRole(m.id, next)
      notifyChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改角色失败')
    }
  }

  const handleRemove = async (m: BillMember) => {
    const label = m.email
    if (!window.confirm(`确定移除成员「${label}」吗？移除后对方将无法再看到这个空间的账。`)) return
    setError('')
    try {
      await removeMember(m.id)
      notifyChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除失败（管理员只能移除普通成员）')
    }
  }

  return (
    <div className="space-y-4">
      {/* 邀请区 */}
      {canManage && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          <div className="text-sm font-medium text-slate-700 mb-3">邀请成员</div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="输入对方注册邮箱"
              className="flex-1 min-w-[200px] px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white focus:outline-none focus:border-primary"
            />
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as BillRole)}
              className="px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white"
              title="邀请时的角色"
            >
              <option value="member">普通用户</option>
              <option value="manager">管理员</option>
            </select>
            <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none">
              <input type="checkbox" checked={canView} onChange={(e) => setCanView(e.target.checked)} className="accent-indigo-500" />
              可看他人账
            </label>
            <button
              onClick={() => void handleInvite()}
              disabled={busy}
              className="px-4 py-2 text-sm rounded-lg bg-primary text-white hover:bg-primary-dark disabled:opacity-50 transition-colors"
            >
              {busy ? '邀请中…' : '发送邀请'}
            </button>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            管理员默认可看他人账、可邀请并移除普通用户；可见性在加入后仍可修改，立即生效。
          </p>
        </div>
      )}

      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* 成员列表 */}
      <div className="rounded-xl border border-slate-100 bg-white overflow-hidden">
        {loading ? (
          <div className="px-4 py-8 text-center text-sm text-slate-400">加载中…</div>
        ) : members.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-slate-400">还没有成员</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-500 text-xs">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">邮箱</th>
                <th className="text-left px-3 py-2.5 font-medium">角色</th>
                <th className="text-left px-3 py-2.5 font-medium">状态</th>
                <th className="text-left px-3 py-2.5 font-medium">可看他人账</th>
                <th className="text-right px-4 py-2.5 font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {members.map((m) => {
                const isSelf = m.role === 'admin' && myRole === 'admin'
                const canEditVisibility = canManage && (myRole === 'admin' || m.role === 'member')
                const canEditRole = myRole === 'admin' && m.role !== 'admin'
                const canRemove = canManage && !isSelf && (myRole === 'admin' || m.role === 'member')
                return (
                  <tr key={m.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-2.5 text-slate-700 truncate max-w-[220px]" title={m.email}>{m.email}</td>
                    <td className="px-3 py-2.5">
                      {canEditRole ? (
                        <select
                          value={m.role}
                          onChange={(e) => void handleRole(m, e.target.value as BillRole)}
                          className="text-xs px-2 py-1 rounded border border-slate-200 bg-white"
                        >
                          <option value="member">普通用户</option>
                          <option value="manager">管理员</option>
                        </select>
                      ) : (
                        <span className="text-xs px-2 py-1 rounded bg-slate-100 text-slate-600">{ROLE_LABEL[m.role]}</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className={`text-xs px-2 py-1 rounded ${
                        m.status === 'accepted' ? 'bg-emerald-50 text-emerald-700'
                          : m.status === 'invited' ? 'bg-amber-50 text-amber-700'
                            : 'bg-slate-100 text-slate-500'
                      }`}>{STATUS_LABEL[m.status]}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      {canEditVisibility ? (
                        <input
                          type="checkbox"
                          checked={m.can_view_others}
                          onChange={(e) => void handleVisibility(m, e.target.checked)}
                          className="accent-indigo-500"
                          title="勾选后可看到空间内其他成员的账"
                        />
                      ) : (
                        <span className="text-xs text-slate-500">{m.can_view_others ? '是' : '否'}</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {canRemove && (
                        <button
                          onClick={() => void handleRemove(m)}
                          className="text-xs text-slate-400 hover:text-red-600 transition-colors"
                        >
                          移除
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

#!/usr/bin/env python3
"""
一次性脚本：把本地 SQLite（桌面版 one_ledger.db）的数据搬到 Supabase 云端账号。

策略：
- 只读本地库，不修改、不删除本地任何数据。
- 云端先清空当前用户的分类类表（那些是注册时自动播种的空默认数据，无账目），
  再按本地数据完整重建，保证分类 ID 映射正确。
- 账目、预算、日期锁直接按云端 schema 写入。
- 每步打印条数，最后核对账目笔数与金额合计。

用法：python3 supabase/migrate_local_data.py <email> <password>
"""
import json
import sqlite3
import sys
import urllib.request
import urllib.error

BASE = 'https://lqlypayeqfjxphgvtsee.supabase.co'
KEY = 'sb_publishable_dMd8dKKECpoUyp5OiR8B4w_Hu4dPlJy'
LOCAL_DB = '/Users/ron/Library/Application Support/com.oneledger.accounting/one_ledger.db'

EMAIL = sys.argv[1] if len(sys.argv) > 1 else None
PASSWORD = sys.argv[2] if len(sys.argv) > 2 else None
if not EMAIL or not PASSWORD:
    print('用法: python3 migrate_local_data.py <email> <password>')
    sys.exit(1)


def api(method, path, body=None, token=None, extra_headers=None):
    """调用 Supabase REST / Auth 接口，返回解析后的 JSON。"""
    url = BASE + path
    headers = {'apikey': KEY, 'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if extra_headers:
        headers.update(extra_headers)
    data = json.dumps(body, ensure_ascii=False).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode('utf-8')
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8')
        raise RuntimeError(f'{method} {path} 失败 HTTP {e.code}: {raw}')


def rows_of(table, schema='public'):
    """读取当前用户的某张表全部行（RLS 自动隔离）。"""
    return api('GET', f'/rest/v1/{table}?select=*', token=TOKEN) or []


def delete_all(table):
    """删除当前用户在某张表的所有行（RLS 保证只删自己的）。"""
    api('DELETE', f'/rest/v1/{table}?user_id=eq.{USER_ID}', token=TOKEN)


def insert_batch(table, rows):
    """批量插入，每批 200 行，带 user_id。"""
    if not rows:
        return []
    result = []
    for i in range(0, len(rows), 200):
        batch = [{**r, 'user_id': USER_ID} for r in rows[i:i + 200]]
        got = api('POST', f'/rest/v1/{table}', body=batch, token=TOKEN,
                  extra_headers={'Prefer': 'return=representation'})
        result.extend(got)
    return result


# ---------- 1. 登录 ----------
print('[1/9] 登录...')
login = api('POST', '/auth/v1/token?grant_type=password',
            {'email': EMAIL, 'password': PASSWORD})
TOKEN = login['access_token']
USER_ID = login['user']['id']
print(f'      登录成功 user_id={USER_ID}')

# ---------- 2. 读本地库 ----------
print('[2/9] 读取本地数据库...')
conn = sqlite3.connect(f'file:{LOCAL_DB}?mode=ro', uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()


def local(table, order='id'):
    cur.execute(f'SELECT * FROM "{table}" ORDER BY "{order}"')
    return [dict(r) for r in cur.fetchall()]


l_categories = local('categories', 'sort_order')
l_subcategories = local('subcategories', 'category_id,sort_order')
l_rules = local('subcategory_rules')
l_budgets = local('budgets')
l_payments = local('payment_methods', 'sort_order')
l_txtypes = local('tx_types', 'sort_order')
l_expenses = local('expenses')
l_days = local('day_attributes', 'date')
l_months = local('month_attributes', 'month')
print(f'      本地: {len(l_expenses)}笔账目, {len(l_categories)}大类, '
      f'{len(l_subcategories)}小类, {len(l_rules)}规则, {len(l_budgets)}预算, '
      f'{len(l_days)}日锁, {len(l_months)}月锁')

# ---------- 3. 清空云端分类类表（自动播种的空数据） ----------
print('[3/9] 清空云端自动播种的分类数据...')
for t in ['subcategory_rules', 'subcategories', 'categories',
          'payment_methods', 'tx_types', 'budgets',
          'expenses', 'day_attributes', 'month_attributes']:
    delete_all(t)
    print(f'      已清空 {t}')

# ---------- 4. 大类（建立 本地id -> 云端id 映射） ----------
print('[4/9] 写入大类...')
cat_rows = [{
    'name': r['name'], 'icon': r['icon'],
    'sort_order': r['sort_order'], 'is_default': r['is_default'],
} for r in l_categories]
new_cats = insert_batch('categories', cat_rows)
cat_map = {}
for old, new in zip(l_categories, new_cats):
    cat_map[old['id']] = new['id']
print(f'      写入 {len(new_cats)} 个大类')

# ---------- 5. 小类（本地 category_id -> 云端 category_id） ----------
print('[5/9] 写入小类...')
sub_rows = []
for r in l_subcategories:
    if r['category_id'] not in cat_map:
        print(f'      警告: 小类 {r["name"]} 的父类 {r["category_id"]} 不存在，跳过')
        continue
    sub_rows.append({
        'category_id': cat_map[r['category_id']],
        'name': r['name'],
        'is_default': r['is_default'],
        'sort_order': r['sort_order'],
        'default_payment_method': r.get('default_payment_method', ''),
        'default_is_non_daily': r.get('default_is_non_daily', 0),
        'default_amount': r.get('default_amount', 0),
        'default_note': r.get('default_note', ''),
        'default_type': r.get('default_type', 'expense'),
    })
new_subs = insert_batch('subcategories', sub_rows)
sub_map = {}
for old, new in zip([r for r in l_subcategories if r['category_id'] in cat_map], new_subs):
    sub_map[old['id']] = new['id']
print(f'      写入 {len(new_subs)} 个小类')

# ---------- 6. 条件规则（本地 subcategory_id -> 云端 id） ----------
print('[6/9] 写入条件规则...')
rule_rows = []
for r in l_rules:
    if r['subcategory_id'] not in sub_map:
        print(f'      警告: 规则引用的小类 {r["subcategory_id"]} 不存在，跳过')
        continue
    rule_rows.append({
        'subcategory_id': sub_map[r['subcategory_id']],
        'sort_order': r['sort_order'],
        'enabled': r['enabled'],
        'conditions': r['conditions'],
        'amount': r['amount'],
    })
new_rules = insert_batch('subcategory_rules', rule_rows)
print(f'      写入 {len(new_rules)} 条规则')

# ---------- 7. 支付方式 / 收支类型 / 预算 ----------
print('[7/9] 写入支付方式、收支类型、预算...')
pay_rows = [{'name': r['name'], 'icon': r['icon'], 'sort_order': r['sort_order']}
            for r in l_payments]
new_pay = insert_batch('payment_methods', pay_rows)
tx_rows = [{'code': r['code'], 'name': r['name'], 'icon': r['icon'],
            'category': r['category'], 'sort_order': r['sort_order']}
           for r in l_txtypes]
new_tx = insert_batch('tx_types', tx_rows)
budget_rows = [{'month': r['month'], 'amount': r['amount']} for r in l_budgets]
new_budgets = insert_batch('budgets', budget_rows)
print(f'      支付方式 {len(new_pay)}, 收支类型 {len(new_tx)}, 预算 {len(new_budgets)}')

# ---------- 8. 账目 ----------
print('[8/9] 写入账目...')
expense_rows = [{
    'amount': r['amount'],
    'category_l1': r['category_l1'],
    'category_l2': r['category_l2'],
    'date': r['date'],
    'note': r.get('note', ''),
    'payment_method': r.get('payment_method', ''),
    'type': r.get('type', 'expense'),
    'is_non_daily': r.get('is_non_daily', 0),
} for r in l_expenses]
new_expenses = insert_batch('expenses', expense_rows)
print(f'      写入 {len(new_expenses)} 笔账目')

# ---------- 9. 日期锁 ----------
print('[9/9] 写入日期锁...')
day_rows = [{'date': r['date'], 'is_locked': r['is_locked']} for r in l_days]
month_rows = [{'month': r['month'], 'is_locked': r['is_locked']} for r in l_months]
new_days = insert_batch('day_attributes', day_rows)
new_months = insert_batch('month_attributes', month_rows)
print(f'      日锁 {len(new_days)}, 月锁 {len(new_months)}')

# ---------- 核对 ----------
print()
print('========== 核对结果 ==========')
cloud_expenses = rows_of('expenses')
cloud_total = round(sum(r['amount'] for r in cloud_expenses), 2)
local_total = round(sum(r['amount'] for r in l_expenses), 2)
print(f'账目笔数: 本地 {len(l_expenses)} / 云端 {len(cloud_expenses)} '
      f'{"✅" if len(l_expenses) == len(cloud_expenses) else "❌"}')
print(f'金额合计: 本地 {local_total} / 云端 {cloud_total} '
      f'{"✅" if abs(local_total - cloud_total) < 0.01 else "❌"}')
for t, local_n in [('categories', len(l_categories)), ('subcategories', len(l_subcategories)),
                   ('subcategory_rules', len(l_rules)), ('budgets', len(l_budgets)),
                   ('payment_methods', len(l_payments)), ('tx_types', len(l_txtypes)),
                   ('day_attributes', len(l_days)), ('month_attributes', len(l_months))]:
    cloud_n = len(rows_of(t))
    print(f'{t}: 本地 {local_n} / 云端 {cloud_n} '
          f'{"✅" if local_n == cloud_n else "❌"}')

conn.close()
print()
print('搬迁完成。')

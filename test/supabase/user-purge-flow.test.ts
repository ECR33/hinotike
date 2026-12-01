/**
 * リボーク連動の端末ミラー消去(0013)の統合テスト。
 * ローカル Supabase + マイグレーション(0001..0013)適用を前提とし、env がなければ自動スキップする。
 *
 * 押さえる点:
 * - revoke_user は revoked_at を立てつつ users.purge_epoch を +1 し、purge_events に
 *   source_id = null / target_email = リボークされた email の監査行を残す
 * - purge_state() は **revoked ユーザでも読める**(登録済み API は通れないが、消去指示だけ読める)
 *   自分の uid と user_purge_epoch を返す。他人の user_purge_epoch は載らない
 * - anon は読めない(execute 権限なし → error。forbidden 分岐は RPC 内の保険)
 * - restore は purge_epoch を戻さない(単調増加 = ミラーは復活しない。再リボークでさらに +1)
 * - データセット単位の指示(0011)とは独立(epochs と user epoch は別カウント)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

const URL = process.env.SUPABASE_URL ?? 'http://localhost:54321'
const PUB_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.NUXT_PUBLIC_SUPABASE_KEY ?? ''
const SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? process.env.NUXT_SUPABASE_SERVICE_ROLE ?? ''

const describeFlow = describe.skipIf(!PUB_KEY || !SECRET_KEY)

const SUPER_EMAIL = 'userpurge_super@example.com'
const MEMBER_EMAIL = 'userpurge_member@example.com'
const OUTSIDER_EMAIL = 'userpurge_outsider@example.com'
const SOURCE_NAME = 'userpurge-flow-dataset'
const TEST_PASSWORD = 'test-password-12345'

let admin: SupabaseClient
let superClient: SupabaseClient
let memberClient: SupabaseClient
let sourceId: number | null = null

async function signInAs(email: string): Promise<SupabaseClient> {
  const user = createClient(URL, PUB_KEY)
  const { error } = await user.auth.signInWithPassword({ email, password: TEST_PASSWORD })
  expect(error).toBeNull()
  return user
}

async function uidOf(client: SupabaseClient): Promise<string> {
  const { data } = await client.auth.getUser()
  return data.user?.id ?? ''
}

async function deleteAuthUser(email: string): Promise<void> {
  const { data: list } = await admin.auth.admin.listUsers()
  for (const u of list?.users ?? []) {
    if (u.email === email) await admin.auth.admin.deleteUser(u.id)
  }
}

async function createLinkedUser(email: string, canPurge: boolean): Promise<SupabaseClient> {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: TEST_PASSWORD,
    email_confirm: true,
  })
  expect(error).toBeNull()
  await admin.from('users').insert({ email, name: email.split('@')[0], can_purge: canPurge })
  const client = await signInAs(email)
  expect((await client.rpc('link_my_user')).error).toBeNull()
  return client
}

async function userRow(email: string) {
  const { data } = await admin
    .from('users')
    .select('revoked_at, revoked_by, purge_epoch')
    .eq('email', email)
    .maybeSingle()
  return data
}

describeFlow('リボーク → users.purge_epoch +1 → purge_state は revoked でも読める → restore は epoch を戻さない', () => {
  beforeAll(async () => {
    admin = createClient(URL, SECRET_KEY)
    await admin.from('users').delete().eq('email', SUPER_EMAIL)
    await admin.from('users').delete().eq('email', MEMBER_EMAIL)
    await admin.from('users').delete().eq('email', OUTSIDER_EMAIL)
    await admin.from('sync_sources').delete().eq('name', SOURCE_NAME)
    // 監査行は「不変」方針だが、テストでは過去のランの行を数えないように片付ける(admin delete)
    await admin.from('purge_events').delete().eq('target_email', MEMBER_EMAIL)
    await deleteAuthUser(SUPER_EMAIL)
    await deleteAuthUser(MEMBER_EMAIL)
    await deleteAuthUser(OUTSIDER_EMAIL)

    superClient = await createLinkedUser(SUPER_EMAIL, true)
    memberClient = await createLinkedUser(MEMBER_EMAIL, false)
    // 認証のみ・未登録のユーザ(users 行なしの epoch = 0 側を確認する)
    await admin.auth.admin.createUser({ email: OUTSIDER_EMAIL, password: TEST_PASSWORD, email_confirm: true })

    const { data: created, error } = await admin
      .from('sync_sources')
      .insert({ name: SOURCE_NAME, spreadsheet_id: 'userpurge-test-sheet', code_column: 'code' })
      .select('id, purge_epoch')
    expect(error).toBeNull()
    sourceId = created?.[0]?.id ?? null
    expect(sourceId).toBeTypeOf('number')

    // 0011 のデータセット指示を1回出しておく(epochs と利用者 epoch が別カウントであることを確認する)
    const issued = await superClient.rpc('issue_dataset_purge', { p_source_id: sourceId! })
    expect((issued.data as { status: string }).status).toBe('ok')
  })

  it('revoke_user は revoked_at を立てて purge_epoch を +1 し、target_email の監査行を残す', async () => {
    const { data, error } = await superClient.rpc('revoke_user', { p_email: MEMBER_EMAIL })
    expect(error).toBeNull()
    expect((data as { status: string }).status).toBe('ok')

    const row = await userRow(MEMBER_EMAIL)
    expect(row?.revoked_at).not.toBeNull()
    expect(row?.purge_epoch).toBe(1)

    const { data: audit, error: auditError } = await admin
      .from('purge_events')
      .select('source_id, actor_email, target_email')
      .eq('target_email', MEMBER_EMAIL)
    expect(auditError).toBeNull()
    expect(audit?.length).toBe(1)
    expect(audit?.[0]?.source_id).toBeNull()
    expect(audit?.[0]?.actor_email).toBe(SUPER_EMAIL)
  })

  it('リボーク済みユーザは登録済み RPC は通れないが purge_state() は読める(消去指示だけが届く)', async () => {
    const registered = await memberClient.rpc('is_registered_user')
    expect(registered.data).toBe(false)

    const { data, error } = await memberClient.rpc('purge_state')
    expect(error).toBeNull()
    const res = data as {
      status: string
      uid: string | null
      epochs: Record<string, number>
      user_purge_epoch: number
    }
    expect(res.status).toBe('ok')
    expect(res.uid).toBe(await uidOf(memberClient))
    expect(res.user_purge_epoch).toBe(1)
    // データセット単位の指示(0011)も載るが、利用者 epoch とは別カウント
    expect(res.epochs[String(sourceId!)]).toBe(1)
  })

  it('purge_state は自分の分だけ載せる(他人の purge_epoch は読めない)', async () => {
    const { data } = await superClient.rpc('purge_state')
    const res = data as { status: string; uid: string | null; user_purge_epoch: number }
    expect(res.status).toBe('ok')
    expect(res.uid).toBe(await uidOf(superClient))
    // super はリボークされていないので 0(member の 1 は載らない)
    expect(res.user_purge_epoch).toBe(0)
  })

  it('未登録(authenticated・users 行なし)は 0、anon は forbidden', async () => {
    const outsider = await signInAs(OUTSIDER_EMAIL)
    const { data: outsiderData } = await outsider.rpc('purge_state')
    expect((outsiderData as { status: string; user_purge_epoch: number }).status).toBe('ok')
    expect((outsiderData as { user_purge_epoch: number }).user_purge_epoch).toBe(0)

    const anon = createClient(URL, PUB_KEY)
    const { data: anonData, error: anonError } = await anon.rpc('purge_state')
    // execute を anon/public から revoke しているので HTTP 側で拒否される(data null + error = 指示自体が読めない)
    expect(anonData).toBeNull()
    expect(anonError).not.toBeNull()
  })

  it('restore は purge_epoch を戻さない(単調増加)。再リボークでさらに +1', async () => {
    const { data, error } = await superClient.rpc('restore_user', { p_email: MEMBER_EMAIL })
    expect(error).toBeNull()
    expect((data as { status: string }).status).toBe('ok')

    let row = await userRow(MEMBER_EMAIL)
    expect(row?.revoked_at).toBeNull()
    expect(row?.purge_epoch).toBe(1) // ミラーは捨て済み。解除で復活しない

    const again = await superClient.rpc('revoke_user', { p_email: MEMBER_EMAIL })
    expect((again.data as { status: string }).status).toBe('ok')
    row = await userRow(MEMBER_EMAIL)
    expect(row?.purge_epoch).toBe(2)

    const { data: audit } = await admin
      .from('purge_events')
      .select('target_email')
      .eq('target_email', MEMBER_EMAIL)
    expect(audit?.length).toBe(2)
  })

  afterAll(async () => {
    for (const email of [SUPER_EMAIL, MEMBER_EMAIL, OUTSIDER_EMAIL]) {
      await deleteAuthUser(email) // auth.users 削除で revoked_by / issued_by は set null
    }
    await admin.from('users').delete().eq('email', SUPER_EMAIL)
    await admin.from('users').delete().eq('email', MEMBER_EMAIL)
    await admin.from('users').delete().eq('email', OUTSIDER_EMAIL)
    await admin.from('sync_sources').delete().eq('name', SOURCE_NAME)
    await admin.from('purge_events').delete().eq('target_email', MEMBER_EMAIL)
  })
})

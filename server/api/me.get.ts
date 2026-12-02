import { serverSupabaseClient, serverSupabaseUser } from '#supabase/server'
import { hasDriveBrowseScope } from '#shared/utils/auth'
import { googleTokenScope } from '../utils/googleUser'

/**
 * 現在の認証状態と、users テーブルへの紐付け有無を返す。
 * セッションはモジュール(serverSupabaseUser)が cookie から解決する。
 * users 照会は RLS(users_self_select: auth_user_id = auth.uid())を通し、
 * 明示的な eq('auth_user_id', user.id) も併用する(防御の二重化)。
 */
export default defineEventHandler(async (event) => {
  if (!isSupabaseConfigured(event)) {
    return { authenticated: false, authorized: false, email: null, uid: null }
  }

  const user = await serverSupabaseUser(event)
  if (!user) {
    return { authenticated: false, authorized: false, email: null, uid: null }
  }

  // モジュール 2.x の serverSupabaseUser は JWT クレームを返す(id ではなく sub に UUID が入る)。
  // 旧形状(id)との両対応で UUID を取得する。
  const uid = (user as { id?: string; sub?: string }).sub ?? user.id
  if (!uid) {
    console.error('[me] user object has no uuid (id/sub)')
    throw createError({ statusCode: 500, statusMessage: 'session invalid' })
  }

  const supabase = await serverSupabaseClient(event)
  const { data, error } = await supabase
    .from('users')
    .select('id, email, name, can_purge, can_manage_dataset, revoked_at')
    .eq('auth_user_id', uid)
    .maybeSingle()

  if (error) {
    console.error('[me] users lookup:', error.message)
    throw createError({ statusCode: 500, statusMessage: 'users lookup failed' })
  }

  // Drive のブラウザ scope(`drive.metadata.readonly`)が立っているか(Google の tokeninfo で聞く)。
  // 通常ログインは Drive の scope を要求しないので、未昇格は false = /sync は「昇格」の導線を出す。
  // tokeninfo が失敗したときは false とする(実際の権限の有無は Drive API の 403 が最終判定になる)。
  const { data: sessionData } = await supabase.auth.getSession()
  const providerToken = typeof sessionData.session?.provider_token === 'string' ? sessionData.session.provider_token : null
  const driveScope = providerToken ? hasDriveBrowseScope(await googleTokenScope(providerToken)) : false

  return {
    authenticated: true,
    // リボークされた行(0012)は「未登録」扱い(middleware が /unauthorized へ誘導する)
    authorized: data != null && data.revoked_at == null,
    email: user.email ?? data?.email ?? null,
    uid,
    // 端末データの消去指示・リボークを出せるか(0011/0012。revoked 利用者は false)
    canPurge: data?.can_purge === true && data.revoked_at == null,
    // データセットの管理(スプレッドシートの登録・取り込み)ができるか(0014。revoked 利用者は false)
    canManageDataset: data?.can_manage_dataset === true && data.revoked_at == null,
    driveScope,
  }
})

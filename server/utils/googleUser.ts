import type { H3Event } from 'h3'
import { serverSupabaseClient, serverSupabaseUser } from '#supabase/server'
import { hasDriveBrowseScope } from '#shared/utils/auth'

/**
 * ログイン中のユーザの **Google access token**(Supabase OAuth の `session.provider_token`)。
 *
 * ファイルブラウザ(`GET /api/drive-files`)は**このトークン**で Drive を読む。
 * サービスアカウントのトークンで一覧を作ると、そのアカウントに共有されているファイル**すべて**が
 * 候補に出て、一般ユーザに公開していないシートまで読めた(共有設定の範囲がアプリの意図より広い)。
 * ユーザのトークンなら「そのユーザが Drive で見ているもの」だけが候補になる。
 *
 * トークンは**保存せず**、リクエスト内で使い捨てる(DB に置かない)。
 * null の場合(Google OAuth 以外のログイン = dev の password ログイン)は呼び出し側が案内を出す。
 */
export async function userDriveToken(event: H3Event): Promise<string | null> {
  const supabase = await serverSupabaseClient(event)
  const { data } = await supabase.auth.getSession()
  const token = data.session?.provider_token
  return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null
}

/**
 * トークンの **scope** を Google に聞く(`https://oauth2.googleapis.com/tokeninfo?access_token=…`)。
 * 実測: `scope` を返す(space 区切り)。失敗・不明は `null`(権限の有無は Drive API の 403 が最終判定になる)。
 * `/api/me` はこれで `driveScope` を载せる = 画面は「昇格済みか」を正確に出せる。
 */
export async function googleTokenScope(token: string): Promise<string | null> {
  try {
    const info = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`, {
      signal: AbortSignal.timeout(2500),
    }).catch(() => null)
    if (!info?.ok) return null
    const body = (await info.json()) as { scope?: unknown }
    return typeof body.scope === 'string' ? body.scope : null
  } catch {
    return null
  }
}

/** このセッションのトークンが Drive ブラウズ scope(`drive.metadata.readonly`)を持つか。 */
export async function sessionHasDriveBrowseScope(event: H3Event): Promise<boolean> {
  const token = await userDriveToken(event)
  if (!token) return false
  return hasDriveBrowseScope(await googleTokenScope(token))
}

/**
 * データセット管理権(users.can_manage_dataset。0014)があるか。
 * /sync のファイルブラウザと `GET /api/drive-files` は**この利用者だけ**が使える
 * (スキャンだけの大多数は Drive の権限を昇格しない = 漏洩面の縮小)。
 * 照会は RLS(users_self_select)を通す。列がまだ無い環境は false にフォールバックする。
 */
export async function sessionCanManageDataset(event: H3Event): Promise<boolean> {
  const user = await serverSupabaseUser(event)
  const uid = (user as { id?: string; sub?: string } | null)?.sub ?? user?.id
  if (!uid) return false
  const supabase = await serverSupabaseClient(event)
  const { data, error } = await supabase
    .from('users')
    .select('id, can_manage_dataset')
    .eq('auth_user_id', uid)
    .maybeSingle()
  if (error) {
    console.error('[googleUser] can_manage_dataset lookup:', error.message)
    return false
  }
  return data?.can_manage_dataset === true
}

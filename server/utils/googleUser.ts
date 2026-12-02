import type { H3Event } from 'h3'
import { serverSupabaseClient } from '#supabase/server'

/**
 * ログイン中のユーザの **Google access token**(Supabase OAuth の `session.provider_token`)。
 *
 * ファイルブラウザ(`GET /api/drive-files`)は**このトークン**で Drive を読む。
 * サービスアカウントのトークンで一覧を作ると、そのアカウントに共有されているファイル**すべて**が
 * 候補に出て、一般ユーザに公開していないシートまで読めた(共有設定の範囲がアプリの意図より広い)。
 * ユーザのトークンなら「そのユーザが Drive で見ているもの」だけが候補になる。
 *
 * null の場合(Google OAuth 以外のログイン / Drive の scope が無い)は、呼び出し側が案内を出す:
 * - dev の password ログイン(`/api/auth/dev-login`)は provider_token を持たない
 * - ログイン時の scope 要求は `server/api/auth/login.get.ts`(共有定数 `GOOGLE_OAUTH_SCOPES` = Drive の
 *   読み取り `drive.readonly`)。一覧は名前・場所・更新日時・リンクと**共有ドライブの名前**(`drives.list`)が
 *   必要で、シートの中身は読まない(取り込みはサービスアカウント側)。メタデータのみ
 *   (`drive.metadata.readonly`)だと `drives.list` が読めない = 共有ドライブが根の一覧に出ない。
 *   Supabase の provider 既定(email/profile)に GoTrue はこの要求を追加するのでダッシュボードの scope 編集は不要
 *   (実測: authorize の URL が `scope=email+profile+…`)。Google Cloud の OAuth 同意画面(Data Access の Scopes)に
 *   scope が必要で、scope 追加は検証の再申請になる(sensitive scope)
 * トークンは**保存せず**、リクエスト内で使い捨てる(DB に置かない)。
 */
export async function userDriveToken(event: H3Event): Promise<string | null> {
  const supabase = await serverSupabaseClient(event)
  const { data } = await supabase.auth.getSession()
  const token = data.session?.provider_token
  return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null
}

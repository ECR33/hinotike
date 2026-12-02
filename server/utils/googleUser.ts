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
 * null の場合(Google OAuth 以外のログイン / Drive の scope が未追加)は、呼び出し側が案内を出す:
 * - dev の password ログイン(`/api/auth/dev-login`)は provider_token を持たない
 * - Supabase の Google provider の scope に `drive.readonly` が無いと Drive の呼びは 403 になる
 * トークンは**保存せず**、リクエスト内で使い捨てる(DB に置かない)。
 */
export async function userDriveToken(event: H3Event): Promise<string | null> {
  const supabase = await serverSupabaseClient(event)
  const { data } = await supabase.auth.getSession()
  const token = data.session?.provider_token
  return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null
}

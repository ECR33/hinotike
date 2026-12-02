/**
 * 認証まわりの共通ユーティリティ。
 * Nuxt の #shared 経由で pages / app-middleware / server(api・nitro middleware)から import できる。
 * Nuxt 依存の import は置かない(server コンテキストでも安全に読みられるように)。
 */

export interface MeState {
  authenticated: boolean
  authorized: boolean
  email: string | null
  /**
   * `auth.uid()` の UUID。端末内のミラー(IndexedDB)は「取り込んだ利用者」のデータなので、
   * ミラーメタに写した uid とこの uid の一致判定で別ユーザのローカル作業を無効にする
   * (`shared/utils/offline.ts` の `mirrorBelongsToUser`)。未認証は null。
   */
  uid: string | null
  /**
   * 端末データの消去指示を出せる利用者か(0011 の users.can_purge)。
   * 未認証・未登録・オフラインフォールバックは undefined(false 扱い)。
   */
  canPurge?: boolean
}

/**
 * 自アプリ内の相対パスのみ許可する。
 * '//evil.example.com' や '/\evil.example.com' を通さない
 * (プロトコル相対 URL による外部ドメインへのオープンリダイレクト防止)。
 */
export function isSafeLocalPath(p: unknown): p is string {
  return typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/\\')
}

/** URL / UI に載せる固定エラーコード。内部メッセージは画面に露出しない。 */
/**
 * Google OAuth で要求する scope。**Drive のメタデータの読み取り**(`drive.metadata.readonly`)。
 * `/sync` のファイルブラウザの一覧はログインユーザの Drive 権限で読む(`server/utils/googleUser.ts`)が、
 * 必要なのは**ファイルの情報(名前・場所・更新日時・リンク)だけ**で、シートの中身は読みません
 * (取り込み・書き戻しはサービスアカウントが読む)。よって最小の scope を要求する:
 * - `drive.metadata.readonly` = 「See information about your Google Drive files」(内容を読めない)
 * - `drive.readonly` は「See and download all your Google Drive files」で広い(内容をダウンロードできる)
 * - `drive.item.readonly` は Drive API v3 が受け付けない discovery に無い scope なので使えない(実測: discovery の scope 一覧に無い)
 * Supabase の provider 既定(email/profile)に GoTrue は要求した scopes を追加する(実測: authorize の URL が
 * `scope=email+profile+…`)のでダッシュボードの scope 編集は不要。Google Cloud の OAuth 同意画面(Data Access
 * の Scopes)にこの scope を追加し、scope 追加は検証の再申請が必要。
 */
export const GOOGLE_OAUTH_SCOPES = 'https://www.googleapis.com/auth/drive.metadata.readonly'

export const AUTH_ERROR_CODES = [
  'access_denied',
  'no_code',
  'exchange_failed',
  'not_configured',
  'oauth_start_failed',
] as const
export type AuthErrorCode = typeof AUTH_ERROR_CODES[number]

const AUTH_ERROR_MESSAGES: Record<AuthErrorCode, string> = {
  access_denied: 'Google の認可がキャンセルされました',
  no_code: '認証コードを受け取りませんでした',
  exchange_failed: '認証コードの交換に失敗しました。Site URL / Redirect URLs の設定を確認してください',
  not_configured: 'Supabase の URL / key が .env に設定されていません',
  oauth_start_failed: 'Google ログインの開始に失敗しました',
}

/** 未知のコードでも汎用文言にフォールバックする。 */
export function authErrorMessage(code: string): string {
  if ((AUTH_ERROR_CODES as readonly string[]).includes(code)) {
    return AUTH_ERROR_MESSAGES[code as AuthErrorCode]
  }
  return '認証に失敗しました'
}

/**
 * 公開 origin を組み立てる(Cloudflare 隧道経由対応)。
 * 優先順位: 設定した appUrl → x-forwarded-host/proto(隧道が付ける) → リクエストの origin。
 * 隧道経由だとリクエストの origin は localhost になるため、redirect_to に使うと Google 側で拒否される。
 */
export function publicOrigin(opts: {
  appUrl?: string
  forwardedHost?: string
  forwardedProto?: string
  requestOrigin?: string
}): string {
  if (opts.appUrl) return opts.appUrl
  const host = (opts.forwardedHost ?? '').split(',')[0]!.trim()
  if (host) return `${opts.forwardedProto ?? 'https'}://${host}`
  return opts.requestOrigin ?? ''
}

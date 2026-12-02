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
 * Google OAuth で要求する scope。**Drive の読み取り**(`drive.readonly`)。
 * `/sync` のファイルブラウザの一覧はログインユーザの Drive 権限で読む(`server/utils/googleUser.ts`)ので、
 * ログイン時にこの scope を要求する。Supabase の provider 既定(email/profile)に GoTrue は要求した
 * scopes を**追加する**(実測: authorize の URL が `scope=email+profile+https://www.googleapis.com/auth/drive.readonly`)
 * = ダッシュボードの scope 編集は不要。ただし Google Cloud 側の OAuth 同意画面がこの scope を
 * 持っていないクライアントだと、Google の承認画面でエラーになる(同意画面の API scopes に追加)。
 * 取り込み・書き戻しはサービスアカウントが読むので、この scope は一覧(候補出し)だけが必要。
 */
export const GOOGLE_OAUTH_SCOPES = 'https://www.googleapis.com/auth/drive.readonly'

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

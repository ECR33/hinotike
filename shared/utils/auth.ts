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
  /**
   * データセット(スプレッドシートの登録・取り込み)を管理できる利用者か(0014 の users.can_manage_dataset)。
   * `/sync` のファイルブラウザは**この利用者だけ**に出す(スキャンだけの大多数は Drive の権限を昇格しない)。
   */
  canManageDataset?: boolean
  /**
   * このセッションの Google トークンが Drive のブラウザ scope(`drive.metadata.readonly`)を持つか。
   * サーバは `tokeninfo` で確認して載せる(`server/api/me.get.ts`)。不明は undefined(false 扱い)。
   */
  driveScope?: boolean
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
 * Google OAuth の scope。**通常ログインは Drive の権限を要求しない**(Supabase の provider 既定 =
 * openid / email / profile のみ)。大多数のユーザは設定済みの状態で QR をスキャンするだけで、
 * Drive のファイル一覧を読む必要が無いので、Drive の scope を全員に配らない(実測の指摘)。
 * Drive の一覧が必要なのは `/sync` のデータセット設定だけ = **昇格ラウンド**で要求する
 * (`/api/auth/login?scope=…`。Google は incremental authorization で、承認済み scope を再同意せず
 * 足りない分だけ同意する)。
 */
export const GOOGLE_OAUTH_SCOPES = ''

/**
 * `/sync` のファイルブラウザに必要な**最小の** Drive scope。
 * `drive.metadata.readonly` = 「See information about your Google Drive files」で、
 * 名前・親(場所)・更新日時・webViewLink は読める(実測: `files.list` が 200 でこれらのフィールドを返す)。
 * **シートの中身は読まない**(取り込みはサービスアカウント側)。
 * `drives.list`(共有ドライブの名前)は読めない(実測: 403 Insufficient scopes) = 「共有ドライブ」群は
 * 出ないが、共有**フォルダ**をたどる運用では名前と階層が揃うので支障無い。
 */
export const DRIVE_BROWSE_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly'

/** `/api/auth/login` が受け付ける scope のホワイトリスト(それ以外は既定のログインになる)。 */
export const OAUTH_SCOPE_ALLOWLIST: readonly string[] = [DRIVE_BROWSE_SCOPE]

/** クエリの scope をホワイトリストで正規化する(通らなければ undefined = 既定のログイン)。 */
export function safeOAuthScope(v: unknown): string | undefined {
  return typeof v === 'string' && OAUTH_SCOPE_ALLOWLIST.includes(v) ? v : undefined
}

/**
 * `tokeninfo` が返す scope 文字列(space 区切り)に Drive ブラウズ scope が含まれるか。
 * 実測: `https://oauth2.googleapis.com/tokeninfo?access_token=…` は `scope` を返す
 * (例: `openid email profile https://www.googleapis.com/auth/drive.metadata.readonly`)。
 */
export function hasDriveBrowseScope(scope: string | null | undefined): boolean {
  if (typeof scope !== 'string') return false
  return scope.split(/\s+/).includes(DRIVE_BROWSE_SCOPE)
}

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

import { sendRedirect, getHeader } from 'h3'
import { serverSupabaseClient } from '#supabase/server'
import { isSafeLocalPath, publicOrigin, GOOGLE_OAUTH_SCOPES } from '#shared/utils/auth'

/**
 * Google OAuth の開始。ログイン開始はサーバー側で行う(ブラウザ client は使わない)。
 * skipBrowserRedirect で URL を受け取り、自側で sendRedirect する
 * (PKCE verifier はモジュールが cookie に保存するため、リダイレクト後に交換できる)。
 *
 * リダイレクト先は config.public.appUrl(本番の公開baseUrl)優先、未設定ならリクエストの Host。
 * returnTo は isSafeLocalPath で厳格化し、callback に引き継ぐ。
 */
export default defineEventHandler(async (event) => {
  if (!isSupabaseConfigured(event)) {
    return sendRedirect(event, '/login?error=not_configured', 302)
  }

  const config = useRuntimeConfig(event)
  const query = getQuery(event)
  const returnTo = isSafeLocalPath(query.returnTo) ? query.returnTo : '/scan'

  const origin = publicOrigin({
    appUrl: String(config.public.appUrl ?? ''),
    forwardedHost: getHeader(event, 'x-forwarded-host') ?? undefined,
    forwardedProto: getHeader(event, 'x-forwarded-proto') ?? undefined,
    requestOrigin: getRequestURL(event).origin,
  })
  const redirectTo = `${origin}/api/auth-callback?returnTo=${encodeURIComponent(returnTo)}`

  const supabase = await serverSupabaseClient(event)
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo,
      skipBrowserRedirect: true,
      // `/sync` のファイルブラウザは**このユーザの Drive 権限**で一覧を作るので、ログイン時に
      // Drive の読み取り scope を要求する。Supabase の provider 設定(email/profile)に GoTrue は
      // この scopes を**追加する**(実測: authorize の URL が `scope=email+profile+...drive.readonly` になった)
      // = ダッシュボードで scope を編集しなくてもよい。Google の同意画面がこの scope を持っていない
      // OAuth クライアントだと、Google 側で承認エラーになる(Google Cloud の OAuth 同意画面の API scopes に追加)。
      scopes: GOOGLE_OAUTH_SCOPES,
    },
  })

  if (error || !data?.url) {
    console.error('[auth/login] signInWithOAuth:', error?.message)
    return sendRedirect(event, '/login?error=oauth_start_failed', 302)
  }

  return sendRedirect(event, data.url, 302)
})

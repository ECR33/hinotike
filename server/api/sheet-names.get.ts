import { getQuery } from 'h3'
import {
  isSafeSpreadsheetId,
  sheetAccessReasonOf,
  spreadsheetIdFrom,
  type SheetAccessReason,
  type SheetNamesResponse,
} from '#shared/utils/sync'
import { readServiceAccountKey, sheetHeaders, sheetMeta, sheetsAccessToken } from '../utils/googleSheets'

/**
 * 1シートを**サービスアカウントが読めるか** + シート名とワークシート名の一覧(登録済みユーザのみ)。
 *
 * シートの選択は Drive アプリで行い、この画面は**貼り付けたリンク**から ID を読むので、
 * 貼り付けたシートがアプリ側(サービスアカウント)から読めるかはこの応答で確認する。
 * `reason: 'not_shared'` が共有不足の意味(画面は共有先のアドレスと「共有を確認」ボタンを出す)。
 * ファイル名(`spreadsheetTitle`)も返す = 貼り付けた URL には名前が入らないので、
 * 表示名の自動記入と「このシートです」の確認に使う。読み取りのみ(書き込まない)。
 * 失敗は `ok:false` で返す(画面は「ワークシート名」欄の手入力を残す)。
 */
export default defineEventHandler(async (event): Promise<SheetNamesResponse> => {
  await requireRegisteredUser(event)

  const query = getQuery(event)
  const id = spreadsheetIdFrom(query?.spreadsheetId)
  const requested = typeof query?.worksheet === 'string' ? query.worksheet.trim() : ''
  const base: SheetNamesResponse = {
    spreadsheetId: id,
    ok: false,
    error: null,
    reason: 'read_failed',
    titles: [],
    spreadsheetTitle: null,
    headers: null,
    headerWorksheet: null,
  }

  if (!isSafeSpreadsheetId(id)) {
    return { ...base, reason: 'id_invalid', error: 'スプレッドシート ID が読み出せません(ID / シートのリンクを入力してください)' }
  }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, reason: 'key_missing', error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)' }
  }

  try {
    const token = await sheetsAccessToken(sa)
    const meta = await sheetMeta(id, token)
    // ヘッダーは対象タブの 1行目だけ読む(中身は読まない)。指定タブが無ければ最初のシートにフォールバックする
    const target = meta.titles.includes(requested) ? requested : (meta.titles[0] ?? '')
    const headers = target ? await sheetHeaders(id, token, target) : []
    return {
      ...base,
      ok: true,
      reason: 'ok',
      titles: meta.titles,
      spreadsheetTitle: meta.spreadsheetTitle,
      headers,
      headerWorksheet: target || null,
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    return { ...base, reason: sheetAccessReasonOf(message), error: message }
  }
})

import { getQuery } from 'h3'
import {
  isSafeSpreadsheetId,
  sheetAccessReasonOf,
  spreadsheetIdFrom,
  type SheetAccessReason,
  type SheetNamesResponse,
} from '#shared/utils/sync'
import { readServiceAccountKey, sheetTitles, sheetsAccessToken } from '../utils/googleSheets'

/**
 * 1シートを**サービスアカウントが読めるか** + ワークシート名の一覧(登録済みユーザのみ)。
 *
 * `/sync` のファイルブラウザは候補を**ユーザの権限**で出すので、選んだシートがアプリ側(サービス
 * アカウント)から読めるかは別問題になる。この応答がその確認で、`reason: 'not_shared'` が共有不足の意味
 * (画面は共有先のアドレスと「共有を確認」ボタンを出す)。読み取りのみ(書き込まない)。
 * 失敗は `ok:false` で返す(画面は「ワークシート名」欄の手入力を残す)。
 */
export default defineEventHandler(async (event): Promise<SheetNamesResponse> => {
  await requireRegisteredUser(event)

  const id = spreadsheetIdFrom(getQuery(event)?.spreadsheetId)
  const base: SheetNamesResponse = { spreadsheetId: id, ok: false, error: null, reason: 'read_failed', titles: [] }

  if (!isSafeSpreadsheetId(id)) {
    return { ...base, reason: 'id_invalid', error: 'スプレッドシート ID が読み出せません(ファイルを選ぶか、ID/リンクを入力してください)' }
  }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, reason: 'key_missing', error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)' }
  }

  try {
    const token = await sheetsAccessToken(sa)
    return { ...base, ok: true, reason: 'ok', titles: await sheetTitles(id, token) }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    return { ...base, reason: sheetAccessReasonOf(message), error: message }
  }
})

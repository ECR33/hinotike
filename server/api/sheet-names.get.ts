import { getQuery } from 'h3'
import { isSafeSpreadsheetId, spreadsheetIdFrom, type SheetNamesResponse } from '#shared/utils/sync'
import { readServiceAccountKey, sheetTitles, sheetsAccessToken } from '../utils/googleSheets'

/**
 * 1シートの**ワークシート名の一覧**(登録済みユーザのみ)。`/sync` のファイルブラウザで
 * ファイルを選んだあと、読むタブを名前で選べるようにする(リンクの `#gid=` は内部の数値 ID で
 * ワークシート名にならないため、名前を選ぶにはここを読む)。
 * 読み取りのみ(書き込まない)。失敗は `ok:false` で返す(画面は「ワークシート名」欄の手入力を残す)。
 */
export default defineEventHandler(async (event): Promise<SheetNamesResponse> => {
  await requireRegisteredUser(event)

  const id = spreadsheetIdFrom(getQuery(event)?.spreadsheetId)
  const base: SheetNamesResponse = { spreadsheetId: id, ok: false, error: null, titles: [] }

  if (!isSafeSpreadsheetId(id)) {
    return { ...base, error: 'スプレッドシート ID が読み出せません(ファイルを選ぶか、ID/リンクを入力してください)' }
  }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)' }
  }

  try {
    const token = await sheetsAccessToken(sa)
    return { ...base, ok: true, titles: await sheetTitles(id, token) }
  } catch (e: unknown) {
    return { ...base, error: e instanceof Error ? e.message : String(e) }
  }
})

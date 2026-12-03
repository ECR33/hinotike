import { getQuery } from 'h3'
import {
  isSafeSpreadsheetId,
  sheetAccessReasonOf,
  spreadsheetIdFrom,
  type SheetColumnValuesResponse,
} from '#shared/utils/sync'
import { readServiceAccountKey, sheetColumnValues, sheetMeta, sheetsAccessToken } from '../utils/googleSheets'

/**
 * 行フィルタのカラムの**値の候補**(登録済みユーザのみ)。
 *
 * 「フィルタのカラムを選んだ後に値を指定する」流れなので、選んだ列の値を読む(ヘッダー + その1列のみ)。
 * 対象タブが分からなければ最初のシートにフォールバックする(`sheet-names` と同じ)。
 * 値が読めない理由(`sheet_not_shared` / `column_missing`)はそのまま返す = 画面は手入力欄を普通に出す。
 * 読み取りのみ(書き込まない)。失敗は `ok:false`(API を落とさない)。
 */
export default defineEventHandler(async (event): Promise<SheetColumnValuesResponse> => {
  await requireRegisteredUser(event)

  const query = getQuery(event)
  const id = spreadsheetIdFrom(query?.spreadsheetId)
  const requested = typeof query?.worksheet === 'string' ? query.worksheet.trim() : ''
  const column = typeof query?.column === 'string' ? query.column.trim() : ''
  const base: SheetColumnValuesResponse = {
    spreadsheetId: id,
    worksheet: requested || null,
    column,
    ok: false,
    error: null,
    reason: 'read_failed',
    values: [],
    truncated: false,
    rowsRead: 0,
  }

  if (!isSafeSpreadsheetId(id)) {
    return { ...base, reason: 'id_invalid', error: 'スプレッドシート ID が読み出せません(ID / シートのリンクを入力してください)' }
  }
  if (!column) {
    return { ...base, reason: 'column_missing', error: '行フィルタのカラムが選ばれていません' }
  }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, reason: 'key_missing', error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)' }
  }

  try {
    const token = await sheetsAccessToken(sa)
    const meta = await sheetMeta(id, token)
    const target = meta.titles.includes(requested) ? requested : (meta.titles[0] ?? '')
    if (!target) return { ...base, reason: 'column_missing', error: '読むワークシートがありません' }
    const res = await sheetColumnValues(id, token, target, column)
    if (res.reason === 'column_missing') {
      return { ...base, worksheet: target, reason: 'column_missing', error: `カラム "${column}" がこのワークシートのヘッダーに見えません` }
    }
    return { ...base, worksheet: target, ok: true, reason: 'ok', values: res.values, truncated: res.truncated, rowsRead: res.rowsRead }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    return { ...base, reason: sheetAccessReasonOf(message), error: message }
  }
})

import { readBody } from 'h3'
import { normalizeSources, type SourceConfigResponse, type SyncSource } from '#shared/utils/sync'
import { apiFailure } from '../utils/apiError'
import { canReadSpreadsheet, readServiceAccountKey } from '../utils/googleSheets'
import { loadSources, saveSources } from '../utils/syncRun'

/**
 * データセット(取り込み定義)の保存(追加・更新・削除)。登録済みユーザのみ。
 * 送られたリストが正 = リストに無い id の行は削除される(動的増減)。id 無しは新規 insert。
 * 入力は normalizeSources で正規化する(不正スプレッドシート ID・空名・重複名は項目単位で補正し throw しない)。
 * spreadsheetId の空文字は保存できる(未設定 = 取り込みは 400 で拒否される)。
 * 記録モード(scan_modes.source_id)が紐づくデータセットの削除は FK の restrict で 400 にする。
 *
 * **保存前の共有検証**: シートは Drive 側で選んでリンクを貼り付ける(このアプリは Drive の一覧を作らない)ので、
 * サービスアカウントが読めないシートを登録できてしまう(登録すると取り込みは失敗する)。
 * **変更された**項目(新しい id / 以前と違う spreadsheetId)だけ サービスアカウントの読み取りを試す
 * (既存行と同じ ID は再検証しない = Google の往復を節約)。読めない項目は 400(`sheet_not_shared`)で
 * 保存を通さず、共有先のアドレスを案内に載せる。鍵が無い環境では検証しない(取り込み側が案内する)。
 */
export default defineEventHandler(async (event): Promise<SourceConfigResponse> => {
  const { user } = await requireRegisteredUser(event)

  const body = await readBody<{ sources?: unknown }>(event)
  if (!body || typeof body !== 'object' || !Array.isArray(body.sources)) {
    throw createError({ statusCode: 400, statusMessage: 'sources のリストが必要です' })
  }
  const sources = normalizeSources(body.sources)
  if (sources.length === 0) {
    throw createError({ statusCode: 400, statusMessage: 'データセットを 1つ以上残してください(すべて削除はできません)' })
  }

  const sa = await readServiceAccountKey()
  if (sa) {
    const previous = await loadSources(event)
    const known = new Map<number, string>(previous.sources.map((s) => [s.id ?? -1, s.spreadsheetId]))
    const changed = sources.filter((s) => s.spreadsheetId && known.get(s.id ?? -1) !== s.spreadsheetId)
    if (changed.length > 0) {
      const readable = await Promise.all(changed.map((s) => canReadSpreadsheet(s.spreadsheetId, sa)))
      const blocked: SyncSource[] = changed.filter((_, i) => !readable[i])
      if (blocked.length > 0) {
        throw apiFailure(
          400,
          { reason: 'sheet_not_shared', sourceName: blocked[0]?.name, detail: sa.client_email },
          `サービスアカウントが読み取れないシートがあります(共有が必要です): ${blocked.map((s) => `"${s.name}"`).join(', ')} / 共有先: ${sa.client_email}`,
        )
      }
    }
  }

  const saved = await saveSources(event, sources, user.email ?? null)

  return {
    sources: saved.sources as SyncSource[],
    serviceAccountConfigured: sa !== null,
    // 共有先のアドレス(ファイル一覧が空のとき「このアドレスに共有してください」を出せる)
    serviceAccountEmail: sa?.client_email ?? null,
    updatedBy: user.email ?? null,
    updatedAt: saved.updatedAt,
    rowMissing: false,
  }
})

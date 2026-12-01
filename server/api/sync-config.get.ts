import type { SourceConfigResponse } from '#shared/utils/sync'
import { readServiceAccountKey } from '../utils/googleSheets'
import { loadSources } from '../utils/syncRun'

/**
 * データセット(取り込み定義)の一覧。登録済みユーザ(requireRegisteredUser)のみ。
 * 定義は DB(public.sync_sources の**複数行**)。行が無い場合は既定値を返す(rowMissing=true)。
 * サービスアカウント鍵の有無も一緒に返す(未設定なら取り込み・書き戻し不可の案内用)。
 */
export default defineEventHandler(async (event): Promise<SourceConfigResponse> => {
  await requireRegisteredUser(event)

  const loaded = await loadSources(event)
  const key = await readServiceAccountKey()
  return {
    sources: loaded.sources,
    serviceAccountConfigured: key !== null,
    // 共有先のアドレス(ファイル一覧が空のとき「このアドレスに共有してください」を出せる)
    serviceAccountEmail: key?.client_email ?? null,
    updatedBy: loaded.updatedBy,
    updatedAt: loaded.updatedAt,
    rowMissing: loaded.rowMissing,
  }
})

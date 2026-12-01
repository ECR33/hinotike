import { offlinePurgeSource, offlineReadAllMetas, readOfflineMetaListFromStorage } from '~/utils/offlineStore'

/**
 * 中央消去指示(0011)の apply 判定(端末側)。
 *
 * 「中央」= Supabase DB。データセット(sync_sources)の purge_epoch が取り込み時のメタの epoch より
 * 大きければ、イベント終了の指示が出ている = **そのデータセットの端末コピーを捨てる**
 * (`offlinePurgeSource`: items 行・メタ・その source のキュー氏名・ページ缓存)。
 * **ローカルコピーは複数あるので全メタを比較する**(作業中のコピーだけではない。指示はデータセット単位)。
 * epoch は単調増加なので何度読んでも同じ結果(idempotent・replay 安全)。
 *
 * 通信失敗は false(消去は「通信したとき opportunist に apply」。次回通信で再 apply される)。
 * 呼び出し点: /scan の mount(ミラー状態を読む前)・flush / ためた記録の確定後(通信のタイミング)。
 */
export async function checkDevicePurge(): Promise<boolean> {
  if (!import.meta.client) return false
  let metas = readOfflineMetaListFromStorage()
  if (metas.length === 0) metas = await offlineReadAllMetas().catch(() => [])
  if (metas.length === 0) return false
  let epochs: Record<number, number>
  try {
    const res = await $fetch<{ epochs?: Record<number, number> }>('/api/purge-state')
    epochs = res.epochs ?? {}
  } catch {
    return false // 通信が無い・失敗: 指示は読めない(次の通信で apply)
  }
  let purged = false
  for (const meta of metas) {
    const current = epochs[meta.sourceId] ?? 0
    if (current <= (meta.purgeEpoch ?? 0)) continue
    try {
      await offlinePurgeSource(meta.sourceId)
      purged = true
    } catch {
      // IDB 側失敗は保守側で「まだ残っている」扱い(次回の apply で再試行)
    }
  }
  return purged
}

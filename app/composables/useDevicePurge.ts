import { offlinePurgeSource, offlineReadAllMetas, readOfflineMetaListFromStorage } from '~/utils/offlineStore'

/** /api/purge-state の応答(server/api/purge-state.get.ts)。epoch は公開カウンタのみ。 */
interface PurgeStateResponse {
  epochs?: Record<number, number>
  /** 自分の users.purge_epoch(0013)。リボークで +1 される */
  userPurgeEpoch?: number
  /** 照会者の uid(自分のミラーだけ捨てる比較に使う) */
  uid?: string | null
}

/**
 * 中央消去指示の apply 判定(端末側)。2種類の指示がある:
 *
 * 1. **データセット単位**(0011): sync_sources.purge_epoch が取り込み時のメタの epoch より大きければ
 *    イベント終了の指示が出ている = **そのデータセットの端末コピーを捨てる**。
 * 2. **利用者単位**(0013): users.purge_epoch が取り込み時のメタの userPurgeEpoch より大きければ
 *    = ログイン権限が剥奪された = **自分の uid のミラー**を捨てる(他のユーザのミラーには効かない)。
 *
 * 削除は `offlinePurgeSource`(items 行・メタ・その source のキュー氏名・ページ缓存)。
 * **ローカルコピーは複数あるので全メタを比較する**(作業中のコピーだけではない)。
 * epoch は単調増加なので何度読んでも同じ結果(idempotent・replay 安全)。
 *
 * リボークされたユーザは登録済み API を通れないが、`/api/purge-state` は「ログインしているだけ」で
 * 読めるので、この判定だけがリボーク後に届く(氏名を端末に残さないための唯一の経路)。
 * 通信失敗は false(消去は「通信したとき opportunist に apply」。次回通信で再 apply される)。
 * 呼び出し点: /scan の mount(ミラー状態を読む前)・flush / ためた記録の確定後(通信のタイミング)、
 * /unauthorized の mount(リボークされたユーザがアプリを開いたとき)。
 */
export async function checkDevicePurge(): Promise<boolean> {
  if (!import.meta.client) return false
  let metas = readOfflineMetaListFromStorage()
  if (metas.length === 0) metas = await offlineReadAllMetas().catch(() => [])
  if (metas.length === 0) return false
  let epochs: Record<number, number>
  let userEpoch = 0
  let uid: string | null = null
  try {
    const res = await $fetch<PurgeStateResponse>('/api/purge-state')
    epochs = res.epochs ?? {}
    userEpoch = res.userPurgeEpoch ?? 0
    uid = res.uid ?? null
  } catch {
    return false // 通信が無い・失敗: 指示は読めない(次の通信で apply)
  }
  let purged = false
  for (const meta of metas) {
    const datasetHit = (epochs[meta.sourceId] ?? 0) > (meta.purgeEpoch ?? 0)
    // 利用者単位の指示は「自分の uid のミラー」だけ対象。別ユーザが取り込んだコピーは捨てない
    const userHit = uid != null && meta.uid === uid && userEpoch > (meta.userPurgeEpoch ?? 0)
    if (!datasetHit && !userHit) continue
    try {
      await offlinePurgeSource(meta.sourceId)
      purged = true
    } catch {
      // IDB 側失敗は保守側で「まだ残っている」扱い(次回の apply で再試行)
    }
  }
  return purged
}

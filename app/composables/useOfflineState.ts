import type { MeState } from '#shared/utils/auth'
import { mirrorBelongsToUser, pickActiveMeta, type OfflineMeta } from '#shared/utils/offline'

/**
 * 「今どちらのデータセットで作業しているか」の画面側状態(SSR は storage を読めないので既定は null)。
 * - metas: この端末の**ローカルコピーのメタ**(複数データセット分。onMounted で localStorage から引き当てる)。
 * - activeSourceId: 作業中のデータセットの id(localStorage の選択と共有。/scan の `scan-source-id` と同じ state)。
 *   **切り替えは `switchSource(id)` = id を書き換えてローカルコピーを引き当てるだけ**(spreadsheet を読み直さない)。
 * - meta: 作業中のデータセットのローカルコピー(`pickActiveMeta`)。コピーが無ければ null = そのデータセットは未取り込み。
 * - queueCount: IndexedDB の記録待機件数(復旧確定ボタンBanner用)。
 * - **uid 紐づけ**: ミラーは取り込んだ利用者の端末データなので、`meta.uid` と現在の認証状態の uid が
 *   一致するときだけローカル作業に使う(`localWork`)。不一致(別ユーザが同じブラウザでログインした)や
 *   uid 未解決は `localWork=false` = API 照会に戻す(`uidMismatch` で画面に削除の案内を出す)。
 * ページは top-level に分解した computed/ref を置く(template の自動 unwrap を使う)。
 */
export function useOfflineState() {
  const metas = useState<OfflineMeta[]>('offline-metas', () => [])
  const queueCount = useState<number>('offline-queue-count', () => 0)
  const authState = useState<MeState | null>('auth-state', () => null)
  /** 作業中のデータセットの id(/scan の activeSourceId と同じ useState。ページ間で共有する)。 */
  const activeSourceId = useState<number | null>('scan-source-id', () => null)
  /** 作業中のデータセットのローカルコピー(切り替えの根)。未取り込みは null。 */
  const meta = computed<OfflineMeta | null>(() => pickActiveMeta(metas.value, activeSourceId.value))
  const enabled = computed(() => meta.value?.enabled === true)
  /** 作業中のデータセットの id(= meta.sourceId。コピーが無いときは null)。 */
  const sourceId = computed<number | null>(() => meta.value?.sourceId ?? null)
  /** ミラーが「今ログインしている利用者」のデータか(どちらの uid が欠けていても false)。 */
  const uidMatch = computed(() => mirrorBelongsToUser(meta.value, authState.value?.uid))
  /** ローカル作業に使えるか(有効フラグ + uid 一致)。false のときは通信の API 照会に戻る。 */
  const localWork = computed(() => enabled.value && uidMatch.value)
  /** ミラーがあるのに uid が一致しない = この端末のデータは別利用者のもの(削除できる旨の案内用)。 */
  const uidMismatch = computed(() => enabled.value && !uidMatch.value)
  /** この利用者が取り込んだローカルコピーの一一覧(切替候補・✓端末 表示用。uid 一致のものだけ)。 */
  const localCopies = computed<OfflineMeta[]>(() =>
    metas.value.filter((m) => mirrorBelongsToUser(m, authState.value?.uid)),
  )

  async function refreshQueueCount(): Promise<void> {
    if (!import.meta.client) return
    try {
      queueCount.value = await offlineQueueCount()
    } catch {
      // IndexedDB が無い/開けない環境は件数だけ 0 のまま(スキャン自体は失敗側で注記が出る)
    }
  }

  /** localStorage のメタ一覧と作業中の選択を引き当てる。ミラーがあるのに認証状態の uid が未解決なら /api/me で引く(通信が無いときは失敗 = 無効扱い)。 */
  async function refreshMeta(): Promise<void> {
    if (!import.meta.client) return
    metas.value = readOfflineMetaListFromStorage()
    const storedActive = readActiveSourceFromStorage()
    if (storedActive !== null) {
      // 選択されている id はそのまま尊重する(コピーが無いデータセットを選んでいる = そのデータセットは未取り込み扱い。別コピーで作業しない)
      activeSourceId.value = storedActive
    } else {
      // 選択が消えている(コピー削除・旧 storage・初回)は有効なコピー → 最初のコピーにフォールバックし、localStorage にも書く
      const fallback = pickActiveMeta(metas.value, null)?.sourceId ?? null
      if (fallback !== null) writeActiveSourceToStorage(fallback)
      activeSourceId.value = fallback
    }
    if (meta.value && !authState.value?.uid) {
      try {
        authState.value = await $fetch<MeState>('/api/me')
      } catch {
        // 通信が無い・認証状態を解決できないときは uid 未解決のまま = ローカル作業は使わない
      }
    }
  }

  /** 作業するデータセットを切り替える(ローカルコピーを引き当てるだけ。spreadsheet を読み直さない)。 */
  function switchSource(sourceId: number): void {
    writeActiveSourceToStorage(sourceId)
    activeSourceId.value = sourceId
  }

  onMounted(() => {
    void refreshMeta()
    void refreshQueueCount()
  })

  return {
    meta,
    metas,
    localCopies,
    activeSourceId,
    queueCount,
    enabled,
    localWork,
    uidMatch,
    uidMismatch,
    sourceId,
    refreshQueueCount,
    refreshMeta,
    switchSource,
  }
}

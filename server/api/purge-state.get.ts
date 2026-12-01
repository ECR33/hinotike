import { serverSupabaseClient } from '#supabase/server'

/**
 * 消去指示の状態(RPC `purge_state()`。0011 のデータセット epoch + 0013 の利用者 epoch)。
 *
 * 権限は **ログインしているだけ**で通る(requireUser。requireRegisteredUser ではない)。
 * リボークされた(0012)利用者は `is_registered_user()` が false なので登録済み API を通れず、
 * そのままでは端末のミラー(氏名・備考)が残り続ける。リボーク後に通信できる唯一の目的は
 * 「消去指示を読んで自分のミラーを捨てる」なので、この読み取りだけ revoked でも開く。
 * 返す値はカウンタのみ(sync_sources の id/purge_epoch と、自分の uid/自分の purge_epoch)。
 * 氏名・備考・他人の epoch は載せない。発動の権限(can_purge)は RPC 側で変わらない。
 *
 * 端末は「取り込み時のメタ(purgeEpoch / userPurgeEpoch)」とこの現在値を比較して捨てる
 * (`app/composables/useDevicePurge.ts`)。epoch は単調増加なので読み取りは idempotent。
 */
export default defineEventHandler(async (event) => {
  await requireUser(event)

  const supabase = await serverSupabaseClient(event)
  const { data, error } = await supabase.rpc('purge_state')
  if (error) {
    console.error('[purge-state] purge_state:', error.message)
    throw createError({ statusCode: 500, statusMessage: 'purge state lookup failed' })
  }

  const res = data as {
    status?: string
    uid?: string | null
    epochs?: Record<string, number> | null
    user_purge_epoch?: number
  }
  if (res.status !== 'ok') {
    // auth.role() が authenticated でない場合は guard が 401 にしている。ここに来るのは想定外 = 500
    console.error('[purge-state] unexpected status:', res.status)
    throw createError({ statusCode: 500, statusMessage: 'purge state lookup failed' })
  }

  const epochs: Record<number, number> = {}
  for (const [id, epoch] of Object.entries(res.epochs ?? {})) {
    const sourceId = Number(id)
    if (Number.isInteger(sourceId) && sourceId > 0) epochs[sourceId] = epoch ?? 0
  }

  return {
    epochs,
    // 自分の users 行の purge_epoch(行なし・未紐付けは 0 = 指示なし)。revoked 行も読む(0013)
    userPurgeEpoch: res.user_purge_epoch ?? 0,
    // 照会者の uid(端末は「自分の uid のミラー」だけを捨てる比較に使う)
    uid: res.uid ?? null,
  }
})

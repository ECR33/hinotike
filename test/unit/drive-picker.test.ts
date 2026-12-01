import { describe, expect, it } from 'vitest'
import { driveSheetQuery, sanitizeDriveSearch, spreadsheetIdFrom } from '../../shared/utils/sync'

describe('sanitizeDriveSearch(Drive の検索語の正規化)', () => {
  it('クォート・バックスラッシュ・制御文字を空白に直し、複数空白を1つにまとめる', () => {
    // Drive の q は `'…'` のリテラルなので、クォートをそのまま渡すとクエリの閉じ位置が崩れる
    expect(sanitizeDriveSearch("フォーム's")).toBe('フォーム s')
    expect(sanitizeDriveSearch('a" or mimeType = "text')).toBe('a or mimeType = text')
    expect(sanitizeDriveSearch('  チケット   2026  ')).toBe('チケット 2026')
    expect(sanitizeDriveSearch('改行\n\t入り')).toBe('改行 入り')
  })

  it('上限で切り、非文字は空にする', () => {
    expect(sanitizeDriveSearch('あ'.repeat(100))).toHaveLength(60)
    expect(sanitizeDriveSearch(null)).toBe('')
    expect(sanitizeDriveSearch(undefined)).toBe('')
    expect(sanitizeDriveSearch('')).toBe('')
  })
})

describe('driveSheetQuery(ファイル一覧の Drive クエリ)', () => {
  it('検索語が空はスプレッドシートすべて', () => {
    expect(driveSheetQuery('')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('   ')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
  })

  it('検索語は名前の部分一致にする(リテラルは1組だけ)', () => {
    expect(driveSheetQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'チケット'",
    )
    // injection 用のクォートは正規化で落ちるため、リテラルが閉じたままになる
    const q = driveSheetQuery("x' or name contains 'y")
    expect(q.match(/'/g)).toHaveLength(4)
    expect(q).toBe("mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'x or name contains y'")
  })
})

describe('選んだファイルの ID はそのままデータセットの spreadsheetId として通る', () => {
  it('Drive のファイル ID(ID そのもの)と webViewLink(リンク)の両方が同じ ID に解決される', () => {
    const id = '1AbcDef-XYZ_1234567890'
    expect(spreadsheetIdFrom(id)).toBe(id)
    expect(spreadsheetIdFrom(`https://docs.google.com/spreadsheets/d/${id}/edit`)).toBe(id)
  })
})

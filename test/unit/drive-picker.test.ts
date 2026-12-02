import { describe, expect, it } from 'vitest'
import {
  driveFolderQuery,
  drivePathLabel,
  driveSheetQuery,
  isSafeDriveId,
  sanitizeDriveSearch,
  sheetAccessReasonOf,
  spreadsheetIdFrom,
  topLevelFolderEntries,
} from '../../shared/utils/sync'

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

describe('driveSheetQuery / driveFolderQuery(フォルダをたどる一覧の Drive クエリ)', () => {
  it('検索語が空はスプレッドシートすべて', () => {
    expect(driveSheetQuery('')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('   ')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
  })

  it('フォルダ ID を渡すとそのフォルダの中だけ(`in parents`)', () => {
    expect(driveSheetQuery('', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and '1FolderId_ABCdef' in parents",
    )
    expect(driveFolderQuery('', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and '1FolderId_ABCdef' in parents",
    )
    expect(driveFolderQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and name contains 'チケット'",
    )
  })

  // フォルダ ID は画面から来る値なので、`q` に載せる前に形を見る(不正な値は条件から落とす)
  it('フォルダ ID が不安全な値のときは全体の一覧になる(クエリに inject しない)', () => {
    expect(driveSheetQuery('', "x' or name contains 'y")).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('', '')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('', null)).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(isSafeDriveId('short')).toBe(false)
    expect(isSafeDriveId('1AbcDef-XYZ_1234567890')).toBe(true)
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

  it('フォルダ ID と検索語を同時に渡す(フォルダ内の絞り込み)', () => {
    expect(driveSheetQuery('チケット', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and '1FolderId_ABCdef' in parents and name contains 'チケット'",
    )
  })
})

describe('drivePathLabel(候補行に出す場所)', () => {
  it('長いパスは末尾の2段だけ残す(根の名前は共通なので情報価値がない)', () => {
    const path = '日野学園PTAドライブ / イベント管理 / 04.ひのまつり / 2026ひのまつり / チケット配布キット'
    expect(drivePathLabel(path)).toBe('…/2026ひのまつり/チケット配布キット')
    expect(drivePathLabel('イベント管理 / 04.ひのまつり')).toBe('イベント管理 / 04.ひのまつり')
    expect(drivePathLabel('親のみ')).toBe('親のみ')
    expect(drivePathLabel(null)).toBe('')
    expect(drivePathLabel('')).toBe('')
  })
})

describe('topLevelFolderEntries(根の一覧は最上位のフォルダだけ)', () => {
  it('マイドライブの直下(parents に root)と、親が一覧に無いフォルダ(共有ドライブの直下)を残す', () => {
    const rows = [
      { id: 'folderRootA', name: 'ひのまつり2026', parents: ['root'] },
      { id: 'sharedTopB', name: '一般会計', parents: ['driveIdXYZ'] },
      { id: 'deepC', name: '00fca1689112797ee8133a370592b76f', parents: ['folderRootA'] },
      { id: 'deepD', name: '063c3544240ce6b6ec618b92161874e4', parents: ['sharedTopB'] },
    ]
    expect(topLevelFolderEntries(rows)).toEqual([
      { id: 'folderRootA', name: 'ひのまつり2026' },
      { id: 'sharedTopB', name: '一般会計' },
    ])
  })

  it('親が不明(親の列が空)は最上位として残す(見落としを防ぐ)', () => {
    expect(topLevelFolderEntries([{ id: 'x', name: '親が見えないフォルダ' }])).toEqual([
      { id: 'x', name: '親が見えないフォルダ' },
    ])
  })
})

describe('sheetAccessReasonOf(アプリがシートを読めない理由を画面の案内にマップする)', () => {
  it('403/401 は共有不足、404 はシートが無い、それ他は read_failed', () => {
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (403): Permission denied')).toBe('not_shared')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (401): Unauthorized')).toBe('not_shared')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (404): Not found')).toBe('not_found')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (500): Internal')).toBe('read_failed')
    expect(sheetAccessReasonOf('ネットワークの失敗')).toBe('read_failed')
    expect(sheetAccessReasonOf(null)).toBe('read_failed')
  })
})

describe('選んだファイルの ID はそのままデータセットの spreadsheetId として通る', () => {
  it('Drive のファイル ID(ID そのもの)と webViewLink(リンク)の両方が同じ ID に解決される', () => {
    const id = '1AbcDef-XYZ_1234567890'
    expect(spreadsheetIdFrom(id)).toBe(id)
    expect(spreadsheetIdFrom(`https://docs.google.com/spreadsheets/d/${id}/edit`)).toBe(id)
  })
})

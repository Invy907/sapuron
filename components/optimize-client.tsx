// components/optimize-client.tsx
'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type {
  DrawingCornerBar,
  DrawingDomaDimension,
  DrawingDomaRun,
  DrawingSegment,
  Unit,
} from '@/lib/types/database'
import {
  CornerBarSummarySections,
  DIM_FONT_SCALE_MAX,
  DIM_FONT_SCALE_MIN,
  normalizeCornerBarRowStyle,
  parseCornerBarRowStyles,
  type CornerBarRowStyle,
} from '@/components/corner-bar-summary-view'
import { DomaSummarySections } from '@/components/doma-summary-view'
import { createClient } from '@/lib/supabase/client'
import { getSegmentLabelMap } from '@/lib/segment-labels'
import { optimize, type PieceInput, type OptimizationOutput } from '@/lib/optimizer'
import { OptimizationResultView } from '@/components/optimization-result-view'
import {
  ManufactureListView,
  buildManufactureUnitTotals,
  manufactureLengths,
  type ManufactureLengthOverrides,
  clampMemoFontPx,
  clampOptionalFontPx,
  DATE_FONT_PX_MAX,
  DATE_FONT_PX_MIN,
  ManufactureHeaderFontControls,
  NAME_FONT_PX_MAX,
  NAME_FONT_PX_MIN,
  MEMO_BOX_TOP,
  MEMO_FONT_PX_DEFAULT,
  MEMO_TABLE_GAP_PX,
  type ManufactureLegendPositions,
} from '@/components/manufacture-list-view'
import type { UnitShapeLegendPosition } from '@/components/unit-client'
import {
  DEFAULT_PIECE_LENGTH_ADJUSTMENT_MM,
  cornerBarLabelOverrideStorageKey,
  cornerBarQuantityOverrideStorageKey,
  kakouchouOverrideStorageKey,
  pieceAdjustmentStorageKey,
  printCardPlacementStorageKey,
  printCardPage2PlacementStorageKey,
  printCornerRowHeightStorageKey,
  cornerBarRowStyleStorageKey,
  printCornerDimFontStorageKey,
  printCardZoomStorageKey,
  printLineStorageKey,
  printRuleStorageKey,
  tateCountOverrideStorageKey,
} from '@/lib/optimize-settings'
import {
  PrintLayoutModal,
  parsePrintCardPlacements,
  parsePrintCardZooms,
  parsePrintLines,
  parsePrintRuleSettings,
  DEFAULT_PRINT_RULE_SETTINGS,
  type PrintCard,
  type PrintCardId,
  type PrintCardPlacement,
  type PrintCardPlacements,
  type PrintCardZooms,
  type PrintLine,
  type PrintRuleSettings,
} from '@/components/print-layout-modal'
import {
  getSegmentBars,
  getSegmentEffectiveLengthMm,
} from '@/lib/segment-meta'
import {
  buildUnitCalculationRows,
  type UnitCountRoundingMode,
} from '@/lib/unit-calculations'

const DEFAULT_STOCK_LENGTH_MM = 6000

type ManufactureLegendPositionState = {
  storageKey: string | null
  positions: ManufactureLegendPositions
}

type PrintCardPlacementState = {
  storageKey: string | null
  placements: PrintCardPlacements
}

type PrintLineState = {
  storageKey: string | null
  lines: PrintLine[]
}

type PrintRuleState = {
  storageKey: string | null
  settings: PrintRuleSettings
}

type PrintCardZoomState = {
  storageKey: string | null
  zooms: PrintCardZooms
}


function parseManufactureLegendPositions(raw: string | null): ManufactureLegendPositions {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const positions: ManufactureLegendPositions = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const parsePosition = (candidate: unknown): UnitShapeLegendPosition | null => {
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
        const x = (candidate as { x?: unknown }).x
        const y = (candidate as { y?: unknown }).y
        return typeof x === 'number' &&
          Number.isFinite(x) &&
          x >= 0 &&
          x <= 1 &&
          typeof y === 'number' &&
          Number.isFinite(y) &&
          y >= 0 &&
          y <= 1
          ? { x, y }
          : null
      }

      // 旧形式（D13/D10 のまとまり全体の中心）も、個別位置へ展開して引き継ぐ。
      const legacyGroupPosition = parsePosition(value)
      if (legacyGroupPosition) {
        positions[key] = {
          D13: {
            x: legacyGroupPosition.x,
            y: Math.max(0, legacyGroupPosition.y - 0.1),
          },
          D10: {
            x: legacyGroupPosition.x,
            y: Math.min(1, legacyGroupPosition.y + 0.1),
          },
        }
        continue
      }

      const diameterPositions: Record<string, UnitShapeLegendPosition> = {}
      for (const [diameter, candidate] of Object.entries(value)) {
        const position = parsePosition(candidate)
        if (position) diameterPositions[diameter] = position
      }
      if (Object.keys(diameterPositions).length > 0) positions[key] = diameterPositions
    }
    return positions
  } catch {
    return {}
  }
}

export function OptimizeClient({
  projectId,
  segments,
  initialFocusSegmentId,
  initialPieceLengthAdjustmentMm = DEFAULT_PIECE_LENGTH_ADJUSTMENT_MM,
  autoRun = false,
  units: initialUnits = [],
  cornerBars = [],
  domaRuns = [],
  domaDimensions = [],
}: {
  projectId: string
  segments: DrawingSegment[]
  initialFocusSegmentId?: string | null
  initialPieceLengthAdjustmentMm?: number
  autoRun?: boolean
  units?: Unit[]
  /** 現場内の全図面の付加筋。切断最適化とは別に、結果の最後に集計して出す */
  cornerBars?: DrawingCornerBar[]
  /** 現場内の全図面の土間筋（設置区間）。付加筋と同じく結果の最後に集計して出す */
  domaRuns?: DrawingDomaRun[]
  /** 区域で切る標準筋の位置を測るのに使う */
  domaDimensions?: DrawingDomaDimension[]
}) {
  const [units, setUnits] = useState(initialUnits)
  const segmentLabelById = getSegmentLabelMap(segments)
  const segmentDrawingIdById = Object.fromEntries(
    segments.map((s) => [s.id, s.drawing_id]),
  )

  const [pieceLengthAdjustmentMm] = useState(initialPieceLengthAdjustmentMm)
  const [result, setResult] = useState<OptimizationOutput | null>(null)
  const lengthStorageKey = `optimize-manufacture-lengths:${projectId}`
  const [lengthState, setLengthState] = useState<{ key: string; values: ManufactureLengthOverrides }>({ key: '', values: {} })
  const lengthOverrides = useMemo(() => lengthState.key === lengthStorageKey ? lengthState.values : {}, [lengthState, lengthStorageKey])
  useEffect(() => {
    let values: ManufactureLengthOverrides = {}
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(lengthStorageKey) ?? '{}')
      if (parsed && typeof parsed === 'object') {
        for (const [key, raw] of Object.entries(parsed)) {
          if (!raw || typeof raw !== 'object') continue
          const row: { nominalMm?: number; actualMm?: number } = {}
          for (const field of ['nominalMm', 'actualMm'] as const) {
            const n = (raw as Record<string, unknown>)[field]
            if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) row[field] = n
          }
          if (Object.keys(row).length) values[key] = row
        }
      }
    } catch { values = {} }
    setLengthState({ key: lengthStorageKey, values })
  }, [lengthStorageKey])
  useEffect(() => {
    if (lengthState.key !== lengthStorageKey) return
    try { window.localStorage.setItem(lengthStorageKey, JSON.stringify(lengthState.values)) } catch { /* Keep editing usable. */ }
  }, [lengthState, lengthStorageKey])
  const handleLengthOverrideChange = useCallback((key: string, field: 'nominalMm' | 'actualMm', value: number | null) => {
    setLengthState((prev) => {
      const values = { ...(prev.key === lengthStorageKey ? prev.values : {}) }
      const row = { ...values[key] }
      if (value == null) delete row[field]
      else if (Number.isSafeInteger(value) && value > 0) row[field] = value
      if (Object.keys(row).length) values[key] = row
      else delete values[key]
      return { key: lengthStorageKey, values }
    })
  }, [lengthStorageKey])
  const manufacturePieces = useMemo(() => segments.filter(s => s.bar_type !== 'SPACING').flatMap(seg => {
    const { actualMm } = manufactureLengths(seg, units, pieceLengthAdjustmentMm, lengthOverrides)
    return getSegmentBars(seg, units).flatMap(bar => Array.from({ length: bar.quantity }, () => ({ segmentId: seg.id, lengthMm: actualMm, barType: bar.barType })))
  }), [segments, units, pieceLengthAdjustmentMm, lengthOverrides])
  const barSummaryTable = useMemo(() => result ? buildBarSummaryTable(manufacturePieces) : null, [result, manufacturePieces])
  // 取引先ルール確認前: 例（18.2->18, 13.65->14）と同じ挙動になるよう round 固定
  const [unitCountRoundingMode] = useState<UnitCountRoundingMode>('round')
  const [customerCompany, setCustomerCompany] = useState('')
  const [customerAddress, setCustomerAddress] = useState('')
  const [customerName, setCustomerName] = useState('')
  /** 積み込み日（自由入力。旧データは ISO YYYY-MM-DD） */
  const [customerDate, setCustomerDate] = useState('')
  const [productionText, setProductionText] = useState('')
  const [productionPosition, setProductionPosition] = useState<'inline' | 'below' | 'after-arrival'>('inline')
  /** 積み込みがあるときだけ「つみ込み」の文字を印刷する */
  const [showTsumikomi, setShowTsumikomi] = useState(false)
  /** お客様名・納品日の文字サイズ(px)。null は自動 */
  const [nameFontPx, setNameFontPx] = useState<number | null>(null)
  const [dateFontPx, setDateFontPx] = useState<number | null>(null)
  /** 到着日（自由入力。旧データは YYYY-MM-DDTHH:mm） */
  const [customerArrival, setCustomerArrival] = useState('')
  /** 予定・注意事項などの自由記入メモ（製作図リストの右側） */
  const [customerMemo, setCustomerMemo] = useState('')
  const [customerMemoFontPx, setCustomerMemoFontPx] = useState(MEMO_FONT_PX_DEFAULT)
  const [focusSegmentId, setFocusSegmentId] = useState<string | null>(
    initialFocusSegmentId ?? null,
  )
  const [calculating, setCalculating] = useState(false)
  const autoRunStartedRef = useRef(false)

  const manufactureLegendStorageKey = useMemo(
    () => `optimize-manufacture-legend-positions:${projectId}`,
    [projectId],
  )
  const [manufactureLegendPositionState, setManufactureLegendPositionState] =
    useState<ManufactureLegendPositionState>({ storageKey: null, positions: {} })

  useEffect(() => {
    if (typeof window === 'undefined') return
    setManufactureLegendPositionState({
      storageKey: manufactureLegendStorageKey,
      positions: parseManufactureLegendPositions(
        window.localStorage.getItem(manufactureLegendStorageKey),
      ),
    })
  }, [manufactureLegendStorageKey])

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      manufactureLegendPositionState.storageKey !== manufactureLegendStorageKey
    ) {
      return
    }
    try {
      window.localStorage.setItem(
        manufactureLegendStorageKey,
        JSON.stringify(manufactureLegendPositionState.positions),
      )
    } catch {
      // Ignore storage write errors so dragging remains usable.
    }
  }, [manufactureLegendPositionState, manufactureLegendStorageKey])

  const handleManufactureLegendPositionChange = useCallback(
    (groupKey: string, diameter: string, position: UnitShapeLegendPosition) => {
      setManufactureLegendPositionState((current) => {
        const currentPositions =
          current.storageKey === manufactureLegendStorageKey ? current.positions : {}
        return {
          storageKey: manufactureLegendStorageKey,
          positions: {
            ...currentPositions,
            [groupKey]: {
              ...(currentPositions[groupKey] ?? {}),
              [diameter]: position,
            },
          },
        }
      })
    },
    [manufactureLegendStorageKey],
  )

  const printPlacementStorageKey = useMemo(
    () => printCardPlacementStorageKey(projectId),
    [projectId],
  )
  const [printPlacementState, setPrintPlacementState] = useState<PrintCardPlacementState>({
    storageKey: null,
    placements: {},
  })
  const printCardPlacements =
    printPlacementState.storageKey === printPlacementStorageKey
      ? printPlacementState.placements
      : {}
  /** 印刷レイアウト画面（印刷ボタンで開く） */
  const [printLayoutOpen, setPrintLayoutOpen] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    setPrintPlacementState({
      storageKey: printPlacementStorageKey,
      placements: parsePrintCardPlacements(
        window.localStorage.getItem(printPlacementStorageKey),
      ),
    })
  }, [printPlacementStorageKey])

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      printPlacementState.storageKey !== printPlacementStorageKey
    ) {
      return
    }
    try {
      window.localStorage.setItem(
        printPlacementStorageKey,
        JSON.stringify(printPlacementState.placements),
      )
    } catch {
      // Ignore storage write errors so dragging remains usable.
    }
  }, [printPlacementState, printPlacementStorageKey])

  const handlePrintCardPlacementChange = useCallback(
    (id: PrintCardId, placement: PrintCardPlacement | null) => {
      setPrintPlacementState((current) => {
        const next: PrintCardPlacements = {
          ...(current.storageKey === printPlacementStorageKey ? current.placements : {}),
        }
        if (placement) next[id] = placement
        else delete next[id]
        return { storageKey: printPlacementStorageKey, placements: next }
      })
    },
    [printPlacementStorageKey],
  )

  const printZoomStorageKey = useMemo(() => printCardZoomStorageKey(projectId), [projectId])
  const [printZoomState, setPrintZoomState] = useState<PrintCardZoomState>({
    storageKey: null,
    zooms: {},
  })
  const printCardZooms =
    printZoomState.storageKey === printZoomStorageKey ? printZoomState.zooms : {}

  useEffect(() => {
    if (typeof window === 'undefined') return
    setPrintZoomState({
      storageKey: printZoomStorageKey,
      zooms: parsePrintCardZooms(window.localStorage.getItem(printZoomStorageKey)),
    })
  }, [printZoomStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined' || printZoomState.storageKey !== printZoomStorageKey) {
      return
    }
    try {
      window.localStorage.setItem(printZoomStorageKey, JSON.stringify(printZoomState.zooms))
    } catch {
      // Ignore storage write errors so resizing remains usable.
    }
  }, [printZoomState, printZoomStorageKey])

  const handlePrintCardZoomChange = useCallback(
    (id: PrintCardId, zoom: number | null) => {
      setPrintZoomState((current) => {
        const next: PrintCardZooms = {
          ...(current.storageKey === printZoomStorageKey ? current.zooms : {}),
        }
        if (zoom == null) delete next[id]
        else next[id] = zoom
        return { storageKey: printZoomStorageKey, zooms: next }
      })
    },
    [printZoomStorageKey],
  )

  // 印刷レイアウトの余白に引いた横線と、その上の文字
  const printLinesStorageKey = useMemo(() => printLineStorageKey(projectId), [projectId])
  const [printLineState, setPrintLineState] = useState<PrintLineState>({
    storageKey: null,
    lines: [],
  })
  const printLines = printLineState.storageKey === printLinesStorageKey ? printLineState.lines : []

  useEffect(() => {
    if (typeof window === 'undefined') return
    setPrintLineState({
      storageKey: printLinesStorageKey,
      lines: parsePrintLines(window.localStorage.getItem(printLinesStorageKey)),
    })
  }, [printLinesStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined' || printLineState.storageKey !== printLinesStorageKey) {
      return
    }
    try {
      window.localStorage.setItem(printLinesStorageKey, JSON.stringify(printLineState.lines))
    } catch {
      // Ignore storage write errors so editing remains usable.
    }
  }, [printLineState, printLinesStorageKey])

  const handlePrintLinesChange = useCallback(
    (lines: PrintLine[]) => setPrintLineState({ storageKey: printLinesStorageKey, lines }),
    [printLinesStorageKey],
  )

  // 印刷レイアウトの余白全体に引く罫線（引くページ・間隔・太さ）
  const printRulesStorageKey = useMemo(() => printRuleStorageKey(projectId), [projectId])
  const [printRuleState, setPrintRuleState] = useState<PrintRuleState>({
    storageKey: null,
    settings: DEFAULT_PRINT_RULE_SETTINGS,
  })
  const printRuleSettings =
    printRuleState.storageKey === printRulesStorageKey
      ? printRuleState.settings
      : DEFAULT_PRINT_RULE_SETTINGS

  useEffect(() => {
    if (typeof window === 'undefined') return
    setPrintRuleState({
      storageKey: printRulesStorageKey,
      settings: parsePrintRuleSettings(window.localStorage.getItem(printRulesStorageKey)),
    })
  }, [printRulesStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined' || printRuleState.storageKey !== printRulesStorageKey) {
      return
    }
    try {
      window.localStorage.setItem(printRulesStorageKey, JSON.stringify(printRuleState.settings))
    } catch {
      // Ignore storage write errors so the setting remains usable.
    }
  }, [printRuleState, printRulesStorageKey])

  const handlePrintRuleSettingsChange = useCallback(
    (settings: PrintRuleSettings) =>
      setPrintRuleState({ storageKey: printRulesStorageKey, settings }),
    [printRulesStorageKey],
  )

  // 2 ページ目の位置・大きさ。1 ページ目と同じ形で、原点だけ用紙の左上
  const printPage2StorageKey = useMemo(
    () => printCardPage2PlacementStorageKey(projectId),
    [projectId],
  )
  const [printPage2State, setPrintPage2State] = useState<PrintCardPlacementState>({
    storageKey: null,
    placements: {},
  })
  const printCardPage2Placements =
    printPage2State.storageKey === printPage2StorageKey ? printPage2State.placements : {}

  useEffect(() => {
    if (typeof window === 'undefined') return
    setPrintPage2State({
      storageKey: printPage2StorageKey,
      placements: parsePrintCardPlacements(window.localStorage.getItem(printPage2StorageKey)),
    })
  }, [printPage2StorageKey])

  useEffect(() => {
    if (typeof window === 'undefined' || printPage2State.storageKey !== printPage2StorageKey) {
      return
    }
    try {
      window.localStorage.setItem(printPage2StorageKey, JSON.stringify(printPage2State.placements))
    } catch {
      // Ignore storage write errors so dragging remains usable.
    }
  }, [printPage2State, printPage2StorageKey])

  const handlePrintCardPage2PlacementChange = useCallback(
    (id: PrintCardId, placement: PrintCardPlacement | null) => {
      setPrintPage2State((current) => {
        const next: PrintCardPlacements = {
          ...(current.storageKey === printPage2StorageKey ? current.placements : {}),
        }
        if (placement) next[id] = placement
        else delete next[id]
        return { storageKey: printPage2StorageKey, placements: next }
      })
    },
    [printPage2StorageKey],
  )

  // 付加筋カードの行ごとの高さ（印刷レイアウト画面で行の境目をドラッグして決める）
  const printCornerRowHeightKey = useMemo(
    () => printCornerRowHeightStorageKey(projectId),
    [projectId],
  )
  const [printCornerRowHeightState, setPrintCornerRowHeightState] = useState<{
    storageKey: string | null
    heights: Record<string, number>
  }>({ storageKey: null, heights: {} })
  const printCornerRowHeights =
    printCornerRowHeightState.storageKey === printCornerRowHeightKey
      ? printCornerRowHeightState.heights
      : {}

  useEffect(() => {
    if (typeof window === 'undefined') return
    let heights: Record<string, number> = {}
    try {
      const raw = window.localStorage.getItem(printCornerRowHeightKey)
      const parsed = raw ? (JSON.parse(raw) as unknown) : null
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const n = Number(value)
          if (Number.isFinite(n) && n > 0) heights[key] = n
        }
      }
    } catch {
      heights = {}
    }
    setPrintCornerRowHeightState({ storageKey: printCornerRowHeightKey, heights })
  }, [printCornerRowHeightKey])

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      printCornerRowHeightState.storageKey !== printCornerRowHeightKey
    ) {
      return
    }
    try {
      window.localStorage.setItem(
        printCornerRowHeightKey,
        JSON.stringify(printCornerRowHeightState.heights),
      )
    } catch {
      // ignore
    }
  }, [printCornerRowHeightState, printCornerRowHeightKey])

  /**
   * 行の高さを変えたら、カードに決めてあった高さは外して中身（行の合計）に合わせる。
   * カードの高さが残っていると、行を伸ばした分だけ中身が縮められてしまうため
   */
  const handlePrintCornerRowHeightChange = useCallback(
    (cardId: PrintCardId, rowKey: string, height: number | null) => {
      setPrintCornerRowHeightState((current) => {
        const heights = {
          ...(current.storageKey === printCornerRowHeightKey ? current.heights : {}),
        }
        if (height == null) delete heights[rowKey]
        else heights[rowKey] = height
        return { storageKey: printCornerRowHeightKey, heights }
      })
      const dropHeight = (current: PrintCardPlacementState, storageKey: string) => {
        const placements = current.storageKey === storageKey ? current.placements : {}
        const placement = placements[cardId]
        if (!placement || placement.h == null) return current
        const next = { ...placement }
        delete next.h
        return { storageKey, placements: { ...placements, [cardId]: next } }
      }
      setPrintPlacementState((current) => dropHeight(current, printPlacementStorageKey))
      setPrintPage2State((current) => dropHeight(current, printPage2StorageKey))
    },
    [printCornerRowHeightKey, printPage2StorageKey, printPlacementStorageKey],
  )

  // 印刷レイアウトのカードごとの、形状図の寸法の文字の倍率（客先の指示: 文字の大きさ調整）
  const printCornerDimFontKey = useMemo(() => printCornerDimFontStorageKey(projectId), [projectId])
  const [printCornerDimFontState, setPrintCornerDimFontState] = useState<{
    storageKey: string | null
    scales: Partial<Record<PrintCardId, number>>
  }>({ storageKey: null, scales: {} })
  const printCornerDimFontScales =
    printCornerDimFontState.storageKey === printCornerDimFontKey ? printCornerDimFontState.scales : {}

  useEffect(() => {
    if (typeof window === 'undefined') return
    const scales: Partial<Record<PrintCardId, number>> = {}
    try {
      const raw = window.localStorage.getItem(printCornerDimFontKey)
      const parsed = raw ? (JSON.parse(raw) as unknown) : null
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            scales[key as PrintCardId] = Math.min(DIM_FONT_SCALE_MAX, Math.max(DIM_FONT_SCALE_MIN, value))
          }
        }
      }
    } catch {
      // 読めなければ既定の大きさ
    }
    setPrintCornerDimFontState({ storageKey: printCornerDimFontKey, scales })
  }, [printCornerDimFontKey])

  useEffect(() => {
    if (typeof window === 'undefined' || printCornerDimFontState.storageKey !== printCornerDimFontKey) {
      return
    }
    try {
      window.localStorage.setItem(printCornerDimFontKey, JSON.stringify(printCornerDimFontState.scales))
    } catch {
      // Ignore storage write errors so the setting remains usable.
    }
  }, [printCornerDimFontState, printCornerDimFontKey])

  const handlePrintCornerDimFontChange = useCallback(
    (cardId: PrintCardId, scale: number | null) => {
      setPrintCornerDimFontState((current) => {
        const scales = { ...(current.storageKey === printCornerDimFontKey ? current.scales : {}) }
        if (scale == null) delete scales[cardId]
        else scales[cardId] = scale
        return { storageKey: printCornerDimFontKey, scales }
      })
    },
    [printCornerDimFontKey],
  )

  const handleResetPrintCardPlacements = useCallback(() => {
    setPrintPlacementState({ storageKey: printPlacementStorageKey, placements: {} })
    setPrintZoomState({ storageKey: printZoomStorageKey, zooms: {} })
    setPrintPage2State({ storageKey: printPage2StorageKey, placements: {} })
    setPrintCornerRowHeightState({ storageKey: printCornerRowHeightKey, heights: {} })
    setPrintCornerDimFontState({ storageKey: printCornerDimFontKey, scales: {} })
  }, [
    printCornerDimFontKey,
    printCornerRowHeightKey,
    printPage2StorageKey,
    printPlacementStorageKey,
    printZoomStorageKey,
  ])

  // 付加筋の加工表の行ごとの補足・図の向き・伸び縮み（結果ページで決め、印刷にもそのまま出る）
  const cornerBarRowStyleKey = useMemo(() => cornerBarRowStyleStorageKey(projectId), [projectId])
  const [cornerBarRowStyleState, setCornerBarRowStyleState] = useState<{
    storageKey: string | null
    styles: Record<string, CornerBarRowStyle>
  }>({ storageKey: null, styles: {} })
  const cornerBarRowStyles =
    cornerBarRowStyleState.storageKey === cornerBarRowStyleKey ? cornerBarRowStyleState.styles : {}

  useEffect(() => {
    if (typeof window === 'undefined') return
    setCornerBarRowStyleState({
      storageKey: cornerBarRowStyleKey,
      styles: parseCornerBarRowStyles(window.localStorage.getItem(cornerBarRowStyleKey)),
    })
  }, [cornerBarRowStyleKey])

  useEffect(() => {
    if (typeof window === 'undefined' || cornerBarRowStyleState.storageKey !== cornerBarRowStyleKey) {
      return
    }
    try {
      window.localStorage.setItem(cornerBarRowStyleKey, JSON.stringify(cornerBarRowStyleState.styles))
    } catch {
      // Ignore storage write errors so editing remains usable.
    }
  }, [cornerBarRowStyleState, cornerBarRowStyleKey])

  const handleCornerBarRowStyleChange = useCallback(
    (rowKey: string, style: CornerBarRowStyle) => {
      setCornerBarRowStyleState((current) => {
        const styles = { ...(current.storageKey === cornerBarRowStyleKey ? current.styles : {}) }
        const normalized = normalizeCornerBarRowStyle(style)
        if (normalized) styles[rowKey] = normalized
        else delete styles[rowKey]
        return { storageKey: cornerBarRowStyleKey, styles }
      })
    },
    [cornerBarRowStyleKey],
  )

  const adjustmentStorageKey = useMemo(
    () => pieceAdjustmentStorageKey(projectId),
    [projectId],
  )

  const tateOverrideStorageKey = useMemo(
    () => tateCountOverrideStorageKey(projectId),
    [projectId],
  )
  const [tateCountOverrides, setTateCountOverrides] = useState<Record<string, number>>({})

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(tateOverrideStorageKey)
      if (!raw) {
        setTateCountOverrides({})
        return
      }
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object') {
        setTateCountOverrides({})
        return
      }
      const next: Record<string, number> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const n = Number(value)
        if (Number.isFinite(n) && n >= 0) next[key] = Math.floor(n)
      }
      setTateCountOverrides(next)
    } catch {
      setTateCountOverrides({})
    }
  }, [tateOverrideStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(tateOverrideStorageKey, JSON.stringify(tateCountOverrides))
    } catch {
      // ignore
    }
  }, [tateCountOverrides, tateOverrideStorageKey])

  const handleTateCountOverrideChange = useCallback((rowKey: string, value: number | null) => {
    setTateCountOverrides((prev) => {
      if (value == null) {
        if (!(rowKey in prev)) return prev
        const next = { ...prev }
        delete next[rowKey]
        return next
      }
      const n = Math.max(0, Math.floor(value))
      if (prev[rowKey] === n) return prev
      return { ...prev, [rowKey]: n }
    })
  }, [])

  const kakouchouStorageKey = useMemo(
    () => kakouchouOverrideStorageKey(projectId),
    [projectId],
  )
  const [kakouchouOverrides, setKakouchouOverrides] = useState<Record<string, number>>({})

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(kakouchouStorageKey)
      const parsed = raw ? (JSON.parse(raw) as unknown) : null
      const next: Record<string, number> = {}
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const n = Number(value)
          if (Number.isFinite(n) && n > 0) next[key] = Math.floor(n)
        }
      }
      setKakouchouOverrides(next)
    } catch {
      setKakouchouOverrides({})
    }
  }, [kakouchouStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(kakouchouStorageKey, JSON.stringify(kakouchouOverrides))
    } catch {
      // ignore
    }
  }, [kakouchouOverrides, kakouchouStorageKey])

  const handleKakouchouOverrideChange = useCallback((rowKey: string, value: number | null) => {
    setKakouchouOverrides((prev) => {
      if (value == null) {
        if (!(rowKey in prev)) return prev
        const next = { ...prev }
        delete next[rowKey]
        return next
      }
      if (prev[rowKey] === value) return prev
      return { ...prev, [rowKey]: value }
    })
  }, [])

  const cornerBarQuantityStorageKey = useMemo(
    () => cornerBarQuantityOverrideStorageKey(projectId),
    [projectId],
  )
  const [cornerBarQuantityOverrides, setCornerBarQuantityOverrides] = useState<
    Record<string, number>
  >({})

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(cornerBarQuantityStorageKey)
      const parsed = raw ? (JSON.parse(raw) as unknown) : null
      const next: Record<string, number> = {}
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const n = Number(value)
          if (Number.isFinite(n) && n >= 0) next[key] = Math.floor(n)
        }
      }
      setCornerBarQuantityOverrides(next)
    } catch {
      setCornerBarQuantityOverrides({})
    }
  }, [cornerBarQuantityStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(
        cornerBarQuantityStorageKey,
        JSON.stringify(cornerBarQuantityOverrides),
      )
    } catch {
      // ignore
    }
  }, [cornerBarQuantityOverrides, cornerBarQuantityStorageKey])

  const handleCornerBarQuantityOverrideChange = useCallback(
    (rowKey: string, value: number | null) => {
      setCornerBarQuantityOverrides((prev) => {
        if (value == null) {
          if (!(rowKey in prev)) return prev
          const next = { ...prev }
          delete next[rowKey]
          return next
        }
        if (prev[rowKey] === value) return prev
        return { ...prev, [rowKey]: value }
      })
    },
    [],
  )

  const cornerBarLabelStorageKey = useMemo(
    () => cornerBarLabelOverrideStorageKey(projectId),
    [projectId],
  )
  const [cornerBarLabelOverrides, setCornerBarLabelOverrides] = useState<
    Record<string, string>
  >({})

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(cornerBarLabelStorageKey)
      const parsed = raw ? (JSON.parse(raw) as unknown) : null
      const next: Record<string, string> = {}
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim() !== '') next[key] = value
        }
      }
      setCornerBarLabelOverrides(next)
    } catch {
      setCornerBarLabelOverrides({})
    }
  }, [cornerBarLabelStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(
        cornerBarLabelStorageKey,
        JSON.stringify(cornerBarLabelOverrides),
      )
    } catch {
      // ignore
    }
  }, [cornerBarLabelOverrides, cornerBarLabelStorageKey])

  const handleCornerBarLabelOverrideChange = useCallback(
    (rowKey: string, value: string | null) => {
      setCornerBarLabelOverrides((prev) => {
        if (value == null) {
          if (!(rowKey in prev)) return prev
          const next = { ...prev }
          delete next[rowKey]
          return next
        }
        if (prev[rowKey] === value) return prev
        return { ...prev, [rowKey]: value }
      })
    },
    [],
  )

  const unitCalculationRows = useMemo(
    () =>
      buildUnitCalculationRows(
        segments.map(seg => ({ ...seg, length_mm: manufactureLengths(seg, units, pieceLengthAdjustmentMm, lengthOverrides).nominalMm })),
        units,
        unitCountRoundingMode,
        pieceLengthAdjustmentMm,
      ),
    [pieceLengthAdjustmentMm, segments, unitCountRoundingMode, units, lengthOverrides],
  )

  /** 製作図リストの「計」行と材料取りで同じ数量・タテ筋合計を使う */
  const manufactureTotalsByUnitId = useMemo(
    () =>
      buildManufactureUnitTotals(
        segments,
        units,
        pieceLengthAdjustmentMm,
        tateCountOverrides,
        lengthOverrides,
      ),
    [pieceLengthAdjustmentMm, segments, tateCountOverrides, units, lengthOverrides],
  )

  const handleShapeLengthSave = useCallback(
    async (unitId: string, lengthMm: number) => {
      if (
        unitId.startsWith('mock-') ||
        unitId.startsWith('local-')
      ) {
        return
      }

      const unit = units.find((u) => u.id === unitId)
      if (!unit) {
        throw new Error('ユニットが見つかりません')
      }

      const rebar_layout = {
        ...(unit.rebar_layout ?? { rebars: [], spacings: [], annotations: [] }),
        shape_length_mm: lengthMm,
      }

      const supabase = createClient()
      const { error } = await supabase
        .from('units')
        .update({ rebar_layout })
        .eq('id', unitId)

      if (error) throw error

      setUnits((prev) =>
        prev.map((u) => (u.id === unitId ? { ...u, rebar_layout } : u)),
      )
    },
    [units],
  )

  const customerInfoStorageKey = useMemo(
    () => `optimize-customer-info:${projectId}`,
    [projectId],
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(customerInfoStorageKey)
      if (!raw) return
      const parsed = JSON.parse(raw) as {
        company?: string
        address?: string
        name?: string
        date?: string
        productionText?: string
        productionPosition?: string
        showTsumikomi?: boolean
        nameFontPx?: number | null
        dateFontPx?: number | null
        arrival?: string
        memo?: string
        memoFontPx?: number
      }
      setCustomerCompany(parsed.company ?? '')
      setCustomerAddress(parsed.address ?? '')
      setCustomerName(parsed.name ?? '')
      setCustomerDate(parsed.date ?? '')
      setProductionText(typeof parsed.productionText === 'string' ? parsed.productionText : '')
      setProductionPosition(parsed.productionPosition === 'below' || parsed.productionPosition === 'after-arrival' ? parsed.productionPosition : 'inline')
      // 積み込みが必要な図面は一部だけなので、明示的にチェックしていない現場は出さない
      setShowTsumikomi(parsed.showTsumikomi === true)
      setNameFontPx(clampOptionalFontPx(parsed.nameFontPx, NAME_FONT_PX_MIN, NAME_FONT_PX_MAX))
      setDateFontPx(clampOptionalFontPx(parsed.dateFontPx, DATE_FONT_PX_MIN, DATE_FONT_PX_MAX))
      setCustomerArrival(parsed.arrival ?? '')
      setCustomerMemo(parsed.memo ?? '')
      setCustomerMemoFontPx(
        parsed.memoFontPx == null
          ? MEMO_FONT_PX_DEFAULT
          : clampMemoFontPx(parsed.memoFontPx),
      )
    } catch {
      // Ignore malformed local data and continue with empty fields.
    }
  }, [customerInfoStorageKey])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(
        customerInfoStorageKey,
        JSON.stringify({
          company: customerCompany,
          address: customerAddress,
          name: customerName,
          date: customerDate,
          productionText,
          productionPosition,
          showTsumikomi,
          nameFontPx,
          dateFontPx,
          arrival: customerArrival,
          memo: customerMemo,
          memoFontPx: customerMemoFontPx,
        }),
      )
    } catch {
      // Ignore storage write errors so the form stays usable.
    }
  }, [
    customerAddress,
    customerArrival,
    customerCompany,
    customerDate,
    productionText,
    productionPosition,
    showTsumikomi,
    nameFontPx,
    dateFontPx,
    customerInfoStorageKey,
    customerMemo,
    customerMemoFontPx,
    customerName,
  ])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(
        adjustmentStorageKey,
        String(pieceLengthAdjustmentMm),
      )
    } catch {
      // Ignore storage write errors.
    }
  }, [adjustmentStorageKey, pieceLengthAdjustmentMm])

  useEffect(() => {
    if (!autoRun || autoRunStartedRef.current) return
    autoRunStartedRef.current = true
    setCalculating(true)
    handleCalculate()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount when autoRun
  }, [autoRun])

  // 長さ・ユニットが変わったら、表示中の切断結果も同じ材料で更新する。
  useEffect(() => {
    if (result) handleCalculate()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- result 更新で計算を繰り返さない。
  }, [manufacturePieces])

  function handleCalculate() {
    const pieces = manufacturePieces
    if (pieces.some(p => !Number.isSafeInteger(p.lengthMm) || p.lengthMm <= 0)) {
      setCalculating(false)
      alert('実寸長さは 1 mm 以上の整数にしてください。')
      return
    }

    if (pieces.length === 0) {
      setCalculating(false)
      alert('計算対象の線分データがありません。先に図面上に線分を追加してください。')
      return
    }

    setCalculating(true)
    queueMicrotask(() => {
      const output = optimize(pieces, DEFAULT_STOCK_LENGTH_MM, {
        algorithm: 'best-fit',
      })
      setResult(output)
      setCalculating(false)
    })
  }

  /** 印刷レイアウト画面の印刷ボタン。押した瞬間だけタイトルを消し、印刷ダイアログに出るファイル名をきれいにする */
  const handlePrint = useCallback(() => {
    const originalTitle = document.title
    document.title = ''
    const restoreTitle = () => {
      document.title = originalTitle
      window.removeEventListener('afterprint', restoreTitle)
    }
    window.addEventListener('afterprint', restoreTitle)
    window.print()
  }, [])

  const closePrintLayout = useCallback(() => setPrintLayoutOpen(false), [])

  // Ctrl+P などで直接印刷したときも、印刷レイアウト画面のシートを印刷する
  const canPrint = result != null && !calculating
  useEffect(() => {
    if (!canPrint) return
    const handleBeforePrint = () => flushSync(() => setPrintLayoutOpen(true))
    window.addEventListener('beforeprint', handleBeforePrint)
    return () => window.removeEventListener('beforeprint', handleBeforePrint)
  }, [canPrint])

  // 画面と印刷レイアウト画面の両方に同じものを出す
  /**
   * 印刷レイアウトで、製作図リストのうち 1 ページ目に収まらない最初のブロックの添字。
   * そこから後ろは「製作図リスト（続き）」のカードにして次のページへ送る
   */
  const [manufactureOverflowIndex, setManufactureOverflowIndex] = useState<number | null>(null)

  const renderManufactureList = (
    tableOverlay?: ReactNode,
    hidePrintMemo = false,
    view?: { groupRange?: { start: number; end?: number }; tableOnly?: boolean },
  ) => (
    <ManufactureListView
      segments={segments}
      units={units}
      adjustmentMm={pieceLengthAdjustmentMm}
      customerCompany={customerCompany}
      onCustomerCompanyChange={setCustomerCompany}
      customerName={customerName}
      onCustomerNameChange={setCustomerName}
      customerAddress={customerAddress}
      onCustomerAddressChange={setCustomerAddress}
      customerDate={customerDate}
      onCustomerDateChange={setCustomerDate}
      productionText={productionText}
      productionPosition={productionPosition}
      onProductionTextChange={setProductionText}
      onProductionPositionChange={setProductionPosition}
      showTsumikomi={showTsumikomi}
      onShowTsumikomiChange={setShowTsumikomi}
      nameFontPx={nameFontPx}
      dateFontPx={dateFontPx}
      customerArrival={customerArrival}
      onCustomerArrivalChange={setCustomerArrival}
      customerMemo={customerMemo}
      onCustomerMemoChange={setCustomerMemo}
      memoFontPx={customerMemoFontPx}
      onMemoFontPxChange={setCustomerMemoFontPx}
      legendPositions={
        manufactureLegendPositionState.storageKey === manufactureLegendStorageKey
          ? manufactureLegendPositionState.positions
          : {}
      }
      onLegendPositionChange={handleManufactureLegendPositionChange}
      lengthOverrides={lengthOverrides}
      onLengthOverrideChange={handleLengthOverrideChange}
      tateCountOverrides={tateCountOverrides}
      onTateCountOverrideChange={handleTateCountOverrideChange}
      tableOverlay={tableOverlay}
      hidePrintMemo={hidePrintMemo}
      groupRange={view?.groupRange}
      tableOnly={view?.tableOnly}
    />
  )

  const barSummaryCard =
    barSummaryTable && barSummaryTable.length > 0 ? (
      <BarSummarySection rows={barSummaryTable} />
    ) : null

  const hookSummaryCard = result ? (
    <OptimizationResultView
      result={result}
      stockLengthMm={DEFAULT_STOCK_LENGTH_MM}
      projectId={projectId}
      segmentLabelById={segmentLabelById}
      segmentDrawingIdById={segmentDrawingIdById}
      focusSegmentId={focusSegmentId ?? undefined}
      unitCalculationRows={unitCalculationRows}
      roundingMode={unitCountRoundingMode}
      units={units}
      onShapeLengthSave={handleShapeLengthSave}
      manufactureTotalsByUnitId={manufactureTotalsByUnitId}
    />
  ) : null

  /** printCardId を渡したとき（印刷レイアウト画面のカード）だけ、行の高さを変えられる */
  const renderCornerBarsCard = (placements: DrawingCornerBar[], printCardId?: PrintCardId) =>
    placements.length > 0 ? (
      <CornerBarSummarySections
        placements={placements}
        kakouchouOverrides={kakouchouOverrides}
        onKakouchouOverrideChange={handleKakouchouOverrideChange}
        labelOverrides={cornerBarLabelOverrides}
        onLabelOverrideChange={handleCornerBarLabelOverrideChange}
        quantityOverrides={cornerBarQuantityOverrides}
        onQuantityOverrideChange={handleCornerBarQuantityOverrideChange}
        rowHeights={printCardId ? printCornerRowHeights : undefined}
        onRowHeightChange={
          printCardId
            ? (rowKey, height) => handlePrintCornerRowHeightChange(printCardId, rowKey, height)
            : undefined
        }
        rowStyles={cornerBarRowStyles}
        onRowStyleChange={handleCornerBarRowStyleChange}
        // 寸法の文字の大きさは印刷レイアウトのカードだけで決める（結果ページの画面の図は変えない）
        dimFontScale={printCardId ? (printCornerDimFontScales[printCardId] ?? 1) : 1}
        onDimFontScaleChange={
          printCardId ? (scale) => handlePrintCornerDimFontChange(printCardId, scale) : undefined
        }
      />
    ) : null

  // 結果ページは付加筋をまとめて 1 枚。印刷では特殊コーナー筋だけ別のカードにして、
  // 大きさ・位置を別々に変えられるようにする（行 key は同じなので手入力はそのまま効く）
  const cornerBarsCard = renderCornerBarsCard(cornerBars)
  const plainCornerBarsCard = renderCornerBarsCard(
    cornerBars.filter((cb) => cb.category !== 'SPECIAL_CORNER' && cb.category !== 'OPENING'),
    'corner-bars',
  )
  const specialCornerBarsCard = renderCornerBarsCard(
    cornerBars.filter((cb) => cb.category === 'SPECIAL_CORNER'),
    'special-corner-bars',
  )
  const openingBarsCard = renderCornerBarsCard(
    cornerBars.filter((cb) => cb.category === 'OPENING'),
    'opening-bars',
  )

  // 土間筋の集計（phase 3）。画面では付加筋の下、印刷では材料取りの列に置くカード
  const domaSummaryCard =
    domaRuns.length > 0 ? <DomaSummarySections runs={domaRuns} dimensions={domaDimensions} /> : null

  const printCards: PrintCard[] = []
  if (barSummaryCard) printCards.push({ id: 'bar-summary', label: '材料取り表', node: barSummaryCard })
  if (hookSummaryCard) printCards.push({ id: 'hook-summary', label: 'フック付', node: hookSummaryCard })
  if (plainCornerBarsCard) {
    printCards.push({ id: 'corner-bars', label: '付加筋', node: plainCornerBarsCard })
  }
  if (specialCornerBarsCard) {
    printCards.push({
      id: 'special-corner-bars',
      label: '特殊コーナー筋',
      node: specialCornerBarsCard,
    })
  }
  if (domaSummaryCard) {
    printCards.push({ id: 'doma-summary', label: '土間筋', node: domaSummaryCard })
  }
  if (openingBarsCard) {
    printCards.push({ id: 'opening-bars', label: '開口補強筋', node: openingBarsCard })
  }
  if (manufactureOverflowIndex != null) {
    printCards.push({
      id: 'manufacture-continued',
      label: '製作図リスト（続き）',
      node: renderManufactureList(undefined, false, {
        groupRange: { start: manufactureOverflowIndex },
        tableOnly: true,
      }),
    })
  }
  // メモは結果ページから外した（予定は積み込み日の下にそろえて書く）。戻すときはここを外す
  /*
  if (customerMemo.trim()) {
    printCards.push({
      id: 'memo',
      label: 'メモ',
      node: (
        <div
          className="whitespace-pre-wrap break-words text-center leading-snug"
          style={{ fontSize: customerMemoFontPx }}
        >
          {customerMemo}
        </div>
      ),
      page1Only: true,
      // 動かす前は従来の印刷と同じ「表の右の余白」に置く。幅は用紙の右端まで（層の幅）
      defaultPlacement: (layer) => {
        const wrap = layer.parentElement
        const table = wrap?.querySelector('table')
        if (!wrap || !table) return null
        const x = table.offsetWidth + MEMO_TABLE_GAP_PX
        return {
          x,
          y: MEMO_BOX_TOP - wrap.offsetTop,
          w: Math.max(80, layer.offsetWidth - x),
        }
      },
    })
  }
  */

  return (
    <div className="space-y-4">
      {/* 計算中表示 */}
      {calculating && (
        <section className="rounded-lg border border-border bg-white p-8 text-center">
          <div className="flex flex-col items-center gap-3 text-muted">
            <span className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            <p className="text-sm font-medium">切断最適化を計算しています...</p>
            <p className="text-xs">しばらくお待ちください</p>
          </div>
        </section>
      )}

      {/* 製作図リスト（新レイアウト・試験導入。計算実行後に表示。既存の計算結果はそのまま残す） */}
      {result && !calculating && (
        <section className="rounded-lg border border-border bg-white p-5">
          {renderManufactureList()}
        </section>
      )}

      {!calculating && (result || cornerBars.length > 0 || domaRuns.length > 0) && (
        <div className="space-y-4">
          {/* 結果 */}
          {result && (
            <section className="space-y-4">
              {barSummaryCard}
              {hookSummaryCard}
            </section>
          )}

          {/* 付加筋 集計結果。画面では切断最適化の結果の後ろに続けて出す */}
          {cornerBarsCard && <section className="space-y-4">{cornerBarsCard}</section>}

          {/* 土間筋 集計結果。画面では付加筋の下に出す */}
          {domaSummaryCard && <section className="w-fit">{domaSummaryCard}</section>}
        </div>
      )}

      {/* 印刷ボタン。このページの一番下に固定する。押すと印刷レイアウト画面を開く */}
      {canPrint && (
        <div className="flex justify-end print:hidden">
          <button
            type="button"
            onClick={() => setPrintLayoutOpen(true)}
            className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-gray-50"
          >
            印刷
          </button>
        </div>
      )}

      {/* 印刷はこの画面のシートだけを出すので、見えている配置がそのまま印刷される */}
      {canPrint && printLayoutOpen && (
        <PrintLayoutModal
          onClose={closePrintLayout}
          onPrint={handlePrint}
          placements={printCardPlacements}
          onPlacementChange={handlePrintCardPlacementChange}
          zooms={printCardZooms}
          onZoomChange={handlePrintCardZoomChange}
          page2Placements={printCardPage2Placements}
          onPage2PlacementChange={handlePrintCardPage2PlacementChange}
          onResetPlacements={handleResetPrintCardPlacements}
          hasOtherLayoutChanges={
            Object.keys(printCornerRowHeights).length > 0 ||
            Object.keys(printCornerDimFontScales).length > 0
          }
          renderPage1={(overlay, layeredIds) => (
            <section className="optimize-print-manufacture">
              {/* 既定位置を測る前（Ctrl+P で直接印刷したときなど）は元のメモを出す */}
              {renderManufactureList(
                overlay,
                layeredIds.has('memo'),
                manufactureOverflowIndex != null
                  ? { groupRange: { start: 0, end: manufactureOverflowIndex } }
                  : undefined,
              )}
            </section>
          )}
          cards={printCards}
          lines={printLines}
          onLinesChange={handlePrintLinesChange}
          ruleSettings={printRuleSettings}
          onRuleSettingsChange={handlePrintRuleSettingsChange}
          onManufactureOverflow={setManufactureOverflowIndex}
          toolbarStart={
            <ManufactureHeaderFontControls
              company={customerCompany}
              name={customerName}
              address={customerAddress}
              date={customerDate}
              arrival={customerArrival}
              showTsumikomi={showTsumikomi}
              nameFontPx={nameFontPx}
              onNameFontPxChange={setNameFontPx}
              dateFontPx={dateFontPx}
              onDateFontPxChange={setDateFontPx}
              className="text-sm"
            />
          }
        />
      )}
    </div>
  )
}

interface BarSummaryRow {
  lengthMm: number
  byBarType: Record<string, number>
  total: number
}

function compareBarTypeDesc(a: string, b: string): number {
  const parse = (value: string) => {
    const match = value.match(/^D(\d+)$/i)
    return match ? Number.parseInt(match[1] ?? '', 10) : null
  }
  const an = parse(a)
  const bn = parse(b)
  if (an != null && bn != null && an !== bn) return bn - an
  if (an != null && bn == null) return -1
  if (an == null && bn != null) return 1
  return a.localeCompare(b)
}

function buildBarSummaryTable(pieces: PieceInput[]): BarSummaryRow[] {
  const map = new Map<number, Map<string, number>>()
  for (const p of pieces) {
    let byType = map.get(p.lengthMm)
    if (!byType) {
      byType = new Map()
      map.set(p.lengthMm, byType)
    }
    byType.set(p.barType, (byType.get(p.barType) ?? 0) + 1)
  }
  const allBarTypes = new Set<string>()
  for (const byType of map.values()) {
    for (const bt of byType.keys()) allBarTypes.add(bt)
  }
  const rows: BarSummaryRow[] = []
  for (const [lengthMm, byType] of map.entries()) {
    const obj: Record<string, number> = {}
    let total = 0
    for (const bt of allBarTypes) {
      const qty = byType.get(bt) ?? 0
      obj[bt] = qty
      total += qty
    }
    rows.push({ lengthMm, byBarType: obj, total })
  }
  rows.sort((a, b) => b.lengthMm - a.lengthMm)
  return rows
}

function BarSummarySection({ rows }: { rows: BarSummaryRow[] }) {
  const allBarTypes = Array.from(
    new Set(rows.flatMap((r) => Object.keys(r.byBarType))),
  ).sort(compareBarTypeDesc)
  const totals: Record<string, number> = {}
  for (const bt of allBarTypes) totals[bt] = 0
  for (const row of rows) {
    for (const bt of allBarTypes) {
      totals[bt] += row.byBarType[bt] ?? 0
    }
  }

  return (
    <div className="print-bar-summary rounded-lg border-2 border-primary bg-white p-5">
      {/* 見出しはカードの中に置く（カードを 1 ページ目へ移しても見出しが一緒に動く） */}
      <h2 className="mb-3 text-base font-semibold">材料取り</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-lg">
          <thead>
            <tr className="border-b-2 border-border text-left">
              <th className="pb-2 pr-4 font-semibold">長さ (mm)</th>
              {allBarTypes.map((bt) => (
                <th key={bt} className="pb-2 px-3 font-semibold text-center">
                  {bt}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.lengthMm}>
                <td className="py-2 pr-4 font-mono font-medium">
                  {row.lengthMm.toLocaleString()}
                </td>
                {allBarTypes.map((bt) => (
                  <td
                    key={bt}
                    className="py-2 px-3 text-center font-mono"
                  >
                    {row.byBarType[bt] || '-'}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-border font-semibold">
              <td className="pt-2 pr-4">合計</td>
              {allBarTypes.map((bt) => (
                <td key={bt} className="pt-2 px-3 text-center font-mono">
                  {totals[bt]}
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}

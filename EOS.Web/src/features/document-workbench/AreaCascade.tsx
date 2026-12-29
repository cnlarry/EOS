import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { apiClient } from '../../services/api'

export interface AreaOption {
  areaCode: string
  areaName: string
  parentCode: string | null
  areaLevel: number
}

interface AreaState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  areas: AreaOption[]
}

let snapshot: AreaState = { status: 'idle', areas: [] }
const listeners = new Set<() => void>()

function emit(next: AreaState) {
  snapshot = next
  listeners.forEach(listener => listener())
}

function ensureAreasLoaded() {
  if (snapshot.status !== 'idle') return
  emit({ status: 'loading', areas: [] })
  apiClient.get<AreaOption[]>('/areas')
    .then(areas => emit({ status: 'ready', areas: Array.isArray(areas) ? areas : [] }))
    .catch(() => emit({ status: 'error', areas: [] }))
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): AreaState {
  return snapshot
}

/** 测试用：清空模块级字典缓存 */
export function resetAreaCacheForTests() {
  snapshot = { status: 'idle', areas: [] }
}

interface AreaCascadeProps {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}

/**
 * 通用省/市/区三级联动控件（FIELDS.FORM_OPTIONS = {"control":"area",...}）。
 * 只提交最深层级区划码；父级选择从区划码反推；字典一次加载后全局复用。
 * 字典加载失败时降级为手输区划码，不把整张表单卡死（服务端仍会校验）。
 */
export function AreaCascade({ value, onChange, disabled = false }: AreaCascadeProps) {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => { ensureAreasLoaded() }, [])

  const areas = state.areas
  const byCode = useMemo(() => new Map(areas.map(area => [area.areaCode, area])), [areas])
  const normalized = value.trim()
  const selected = byCode.get(normalized)
  let provinceCode = ''
  let cityCode = ''
  let districtCode = ''
  if (selected?.areaLevel === 1) {
    provinceCode = selected.areaCode
  } else if (selected?.areaLevel === 2) {
    cityCode = selected.areaCode
    provinceCode = selected.parentCode ?? ''
  } else if (selected?.areaLevel === 3) {
    districtCode = selected.areaCode
    cityCode = selected.parentCode ?? ''
    provinceCode = byCode.get(cityCode)?.parentCode ?? ''
  }

  const provinces = useMemo(() => areas.filter(area => area.areaLevel === 1), [areas])
  const cities = useMemo(() => areas.filter(area => area.areaLevel === 2 && area.parentCode === provinceCode), [areas, provinceCode])
  const districts = useMemo(() => areas.filter(area => area.areaLevel === 3 && area.parentCode === cityCode), [areas, cityCode])

  if (state.status === 'error') {
    return (
      <input
        className="form-control"
        value={value}
        disabled={disabled}
        placeholder="区划码（字典加载失败）"
        onChange={event => onChange(event.target.value.trim())}
      />
    )
  }
  const loading = state.status !== 'ready'

  return (
    <div className="erp-area-cascade">
      <select
        className="form-select"
        aria-label="省份"
        value={provinceCode}
        disabled={disabled || loading}
        onChange={event => onChange(event.target.value)}
      >
        <option value="">省份</option>
        {provinces.map(area => <option key={area.areaCode} value={area.areaCode}>{area.areaName}</option>)}
      </select>
      <select
        className="form-select"
        aria-label="城市"
        value={cityCode}
        disabled={disabled || loading || !provinceCode || cities.length === 0}
        onChange={event => onChange(event.target.value || provinceCode)}
      >
        <option value="">城市</option>
        {cities.map(area => <option key={area.areaCode} value={area.areaCode}>{area.areaName}</option>)}
      </select>
      <select
        className="form-select"
        aria-label="区县"
        value={districtCode}
        disabled={disabled || loading || !cityCode || districts.length === 0}
        onChange={event => onChange(event.target.value || cityCode || provinceCode)}
      >
        <option value="">区县</option>
        {districts.map(area => <option key={area.areaCode} value={area.areaCode}>{area.areaName}</option>)}
      </select>
    </div>
  )
}

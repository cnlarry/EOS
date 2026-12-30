import { useEffect, useState } from 'react'
import { apiClient } from '../../services/api'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { describeApiError } from '../../lib/errors'
import type { ImportDefinitionInfo, ImportFileData, ImportRunRequest, ImportRunResult } from '../import/types'

interface Props {
  moduleId: string
  mode: 'new' | 'edit'
  /** 目标明细表（MODULE_DETAIL_TABLES.T_ID）；缺省由服务端取第一张启用导入的明细表 */
  tableId?: string | null
  masterValues: Record<string, string>
  onClose: () => void
  onImport: (rows: Record<string, string>[]) => void
}

/** 明细导入：只校验不写库，把通过的行追加到当前明细网格，最终随统一表单保存。 */
export function DetailImportDialog({ moduleId, mode, tableId, masterValues, onClose, onImport }: Props) {
  const [definition, setDefinition] = useState<ImportDefinitionInfo | null>(null)
  const [fileData, setFileData] = useState<ImportFileData | null>(null)
  const [mapping, setMapping] = useState<(string | null)[]>([])
  const [result, setResult] = useState<ImportRunResult | null>(null)
  const [busy, setBusy] = useState<'load' | 'parse' | 'validate' | null>('load')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    apiClient.get<ImportDefinitionInfo>(`/document-workbench/${moduleId}/detail-import/definition`, {
      query: tableId ? { mode, tableId } : { mode },
    })
      .then(data => { if (!cancelled) setDefinition(data) })
      .catch(reason => { if (!cancelled) setError(describeApiError(reason, '明细导入定义加载失败。')) })
      .finally(() => { if (!cancelled) setBusy(null) })
    return () => { cancelled = true }
  }, [moduleId, mode, tableId])

  const upload = async (file: File) => {
    setBusy('parse')
    setError(null)
    setResult(null)
    setFileData(null)
    try {
      const form = new FormData()
      form.append('file', file)
      const parseQuery = new URLSearchParams({ mode })
      if (tableId) parseQuery.set('tableId', tableId)
      const data = await apiClient.postForm<ImportFileData>(
        `/document-workbench/${moduleId}/detail-import/parse?${parseQuery.toString()}`, form)
      setFileData(data)
      const fields = definition?.fields ?? []
      setMapping(data.columns.map(column => {
        const text = column.trim().toLowerCase()
        return fields.find(field => field.key.toLowerCase() === text || field.label.trim().toLowerCase() === text)?.key ?? null
      }))
    } catch (reason) {
      setError(describeApiError(reason, '文件解析失败。'))
    } finally {
      setBusy(null)
    }
  }

  const mappedKeys = new Set(mapping.filter((key): key is string => Boolean(key)))
  const missingRequired = (definition?.requiredKeys ?? []).filter(key => !mappedKeys.has(key))

  const runValidate = async () => {
    if (!fileData || !definition) return
    if (missingRequired.length > 0) {
      setError(`必须映射必填列：${missingRequired.join('、')}。`)
      return
    }
    setBusy('validate')
    setError(null)
    try {
      const request: ImportRunRequest = {
        columns: fileData.columns,
        mapping,
        rows: fileData.rows,
        sourceName: fileData.sourceName,
      }
      const outcome = await apiClient.post<ImportRunResult>(
        `/document-workbench/${moduleId}/detail-import/validate?mode=${mode}`,
        { ...request, masterValues, tableId: definition.tableId ?? tableId ?? undefined })
      setResult(outcome)
    } catch (reason) {
      setResult(null)
      setError(describeApiError(reason, '明细导入校验失败。'))
    } finally {
      setBusy(null)
    }
  }

  const confirmImport = () => {
    if (!result) return
    const okRows = result.rows.filter(row => row.ok).map(row => {
      const source = fileData?.rows[row.rowNumber - 2] ?? []
      const values: Record<string, string> = {}
      mapping.forEach((key, index) => {
        if (!key) return
        const raw = source[index]
        if (raw != null && raw.trim() !== '') values[key] = raw
      })
      return values
    })
    if (okRows.length === 0) return
    onImport(okRows)
  }

  const okCount = result ? result.rows.filter(row => row.ok).length : 0
  const failedRows = result?.rows.filter(row => !row.ok) ?? []

  return (
    <Modal
      title="明细导入"
      onClose={onClose}
      dialogClassName="erp-dialog-lg"
      footer={(
        <div className="d-flex gap-2 ms-auto">
          <Button onClick={onClose}>取消</Button>
          <Button variant="secondary" loading={busy === 'validate'} disabled={!fileData || busy !== null} onClick={() => void runValidate()}>测试校验</Button>
          <Button variant="primary" disabled={!result || okCount === 0 || busy !== null} onClick={confirmImport}>导入到明细（{okCount} 行）</Button>
        </div>
      )}
    >
      <div className="erp-detail-import">
        {error ? <div className="alert alert-danger py-2">{error}</div> : null}
        <div className="d-flex flex-wrap gap-3 align-items-center mb-2">
          <input
            type="file"
            accept=".csv,.txt,.tsv,.xlsx,.xlsm"
            disabled={busy !== null || !definition}
            aria-label="选择明细导入文件"
            onChange={event => {
              const file = event.target.files?.[0]
              if (file) void upload(file)
            }}
          />
          {definition ? (
            <span className="text-secondary small">
              目标：{definition.title} / {definition.masterTable} 明细，可填 {definition.fields.length} 列
            </span>
          ) : null}
          {busy ? <span className="text-secondary small">正在处理…</span> : null}
        </div>
        {fileData ? (
          <div className="erp-detail-import-section">
            <div className="fw-semibold mb-1">字段映射（{fileData.sourceName}，共 {fileData.rows.length} 行）</div>
            <div className="erp-detail-import-mapping">
              {fileData.columns.map((column, index) => (
                <label key={`${column}-${index}`} className="erp-detail-import-map-row">
                  <span title={column}>{column}</span>
                  <select
                    className="form-select form-select-sm"
                    aria-label={`映射 ${column}`}
                    value={mapping[index] ?? ''}
                    onChange={event => {
                      const next = [...mapping]
                      next[index] = event.target.value || null
                      setMapping(next)
                      setResult(null)
                    }}
                  >
                    <option value="">（不导入）</option>
                    {(definition?.fields ?? []).map(field => (
                      <option key={field.key} value={field.key}>{field.label}（{field.key}）</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>
        ) : null}
        {result ? (
          <div className="erp-detail-import-section">
            <div className="fw-semibold">
              校验结果：通过 {result.succeeded} 行，失败 {result.failed} 行
            </div>
            {failedRows.length > 0 ? (
              <ul className="erp-detail-import-errors">
                {failedRows.slice(0, 50).map(row => (
                  <li key={row.rowNumber}>
                    第 {row.rowNumber} 行：{(row.fieldErrors ?? []).map(issue => `${issue.field}：${issue.message}`).join('；') || row.message || '校验失败。'}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

import type { ColumnDef, RowData } from '../../lib/tanstackTable'

export interface CheckboxSelectColumnOptions<T extends RowData> {
  /** 哪些行可以勾选；不传表示全部可选。 */
  canSelect?: (row: T) => boolean
  /** 不可选择的行是否显示为已勾选（如“已排”菜品预勾选展示）。 */
  checkedWhenDisabled?: (row: T) => boolean
}

/**
 * 列表首列复选框（工作表头全选 / 行选择）：与 `radioSelectColumn` 同形，只是多选语义。
 *
 * 为什么要抽出来：所有列表的第一列都是这一列，先前它在各页手抄（工作台的版本还带
 * `indeterminate` 半选态）——抄漏一处就表现为"勾得上但全选不生效"或首列不再冻结。
 * 冻结与宽度口径 (`erp-select-column` / `frozenLeft` / 不可拖宽) 随本函数一处定义。
 * 整格点击（td 任意位置等价于点复选框）由 `ErpTable` 对 `select` 列统一处理：
 * 14px 的复选框点偏一点时，靠这层兜住，不会退化成"行点击清空已勾选"。
 */
export function checkboxSelectColumn<T extends RowData>(
  options: CheckboxSelectColumnOptions<T> = {},
): ColumnDef<T, unknown> {
  const canSelect = options.canSelect ?? (() => true)
  return {
    id: 'select',
    enableSorting: false,
    enableHiding: false,
    meta: { className: 'erp-select-column', frozenLeft: true, resizable: false, truncate: false, selectCell: true },
    header: ({ table }) => {
      const selectableRows = table.getRowModel().rows.filter((row) => canSelect(row.original))
      const allSelected = selectableRows.length > 0
        && selectableRows.every((row) => row.getIsSelected())
      const someSelected = selectableRows.some((row) => row.getIsSelected())
      return (
        <input
          className="form-check-input"
          type="checkbox"
          aria-label="选择当前页"
          checked={allSelected}
          ref={(input) => { if (input) input.indeterminate = !allSelected && someSelected }}
          onChange={() => {
            const next = !allSelected
            // 整批一次提交：逐行 toggleSelected 每行都会基于同一个旧状态重算，
            // 批内只有最后一次生效（全选会变成"只选最后一行"）。
            table.setRowSelection((current) => {
              const merged = { ...current }
              selectableRows.forEach((row) => {
                if (next) merged[row.id] = true
                else delete merged[row.id]
              })
              return merged
            })
          }}
        />
      )
    },
    cell: ({ row }) => {
      const selectable = canSelect(row.original)
      const checked = selectable
        ? row.getIsSelected()
        : Boolean(options.checkedWhenDisabled?.(row.original))
      return (
        <input
          className="form-check-input"
          type="checkbox"
          aria-label="选择此行"
          disabled={!selectable}
          checked={checked}
          onChange={row.getToggleSelectedHandler()}
          onClick={(event) => event.stopPropagation()}
        />
      )
    },
  }
}

import { Button } from '../../components/ui/Button'

interface HistoryItem {
  desc: string
}

interface OperationHistoryPanelProps {
  past: HistoryItem[]
  future: HistoryItem[]
  onJump: (index: number) => void
  onUndo: () => void
  onRedo: () => void
}

export function OperationHistoryPanel({ past, future, onJump, onUndo, onRedo }: OperationHistoryPanelProps) {
  return (
    <div className="p-3 d-flex flex-column gap-2">
      <div className="d-flex gap-2">
        <Button size="sm" variant="secondary" disabled={past.length === 0} onClick={onUndo}>
          ← 撤销
        </Button>
        <Button size="sm" variant="secondary" disabled={future.length === 0} onClick={onRedo}>
          重做 →
        </Button>
      </div>
      <div className="text-secondary small">点击历史步骤可跳转恢复（后续步骤转入可重做队列）。</div>
      <div className="d-flex flex-column gap-1">
        {past.map((entry, index) => (
          <Button
            key={`past-${index}`}
            size="sm"
            variant={index === past.length - 1 ? 'secondary' : 'ghost'}
            className="text-start justify-content-start"
            onClick={() => onJump(index)}
          >
            <span className="text-secondary me-1" style={{ fontSize: 9 }}>{index + 1}</span>
            {entry.desc}
          </Button>
        ))}
        <div className="small fw-semibold px-2 py-1">
          当前状态
        </div>
        {future.map((entry, index) => (
          <Button
            key={`future-${index}`}
            size="sm"
            variant="ghost"
            className="text-start justify-content-start text-secondary opacity-75"
            onClick={onRedo}
          >
            <span className="me-1" style={{ fontSize: 9 }}>↦</span>
            {entry.desc}
          </Button>
        ))}
      </div>
    </div>
  )
}

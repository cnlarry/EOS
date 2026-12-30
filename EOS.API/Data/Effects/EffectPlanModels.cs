using System.Text.Json;

namespace EOS.API.Data.Effects;

/// <summary>Effect pipeline trigger events (v1 closed set; ENDCASE/UNENDCASE are placeholders).</summary>
public enum EffectEvent
{
    Save,
    ApproveEffect,
    Deapprove,
    Endcase,
    Unendcase,
    /// <summary>删除前校验：删除不产生"保存后行为"，但主档里的受保护行（如哨兵行）需要在删除前拦下。</summary>
    Delete,

    /// <summary>
    /// 用户主动触发：不由任何单据事件触发，只在用户点击按钮时运行。效果链不会执行这类动作
    /// （<see cref="EffectPlanLoader"/> 加载时即跳过），映射在此只为让事件码是同一份闭集。
    /// </summary>
    Manual,
}

public static class EffectEventMapper
{
    public static bool TryParse(string code, out EffectEvent value)
    {
        switch (code.Trim().ToUpperInvariant())
        {
            case "SAVE": value = EffectEvent.Save; return true;
            case "APPROVE_EFFECT": value = EffectEvent.ApproveEffect; return true;
            case "DEAPPROVE": value = EffectEvent.Deapprove; return true;
            case "ENDCASE": value = EffectEvent.Endcase; return true;
            case "UNENDCASE": value = EffectEvent.Unendcase; return true;
            case "DELETE": value = EffectEvent.Delete; return true;
            case "MANUAL": value = EffectEvent.Manual; return true;
            default: value = default; return false;
        }
    }

    /// <summary>
    /// Whether a configured action participates in the running event. DEAPPROVE mirrors
    /// the APPROVE_EFFECT chain (each action executes its reverse semantics), so approve
    /// actions are candidates for a deapprove run as well.
    /// </summary>
    public static bool AppliesTo(string eventCode, EffectEvent executionEvent) =>
        TryParse(eventCode, out var configured)
        && (configured == executionEvent
            || (executionEvent == EffectEvent.Deapprove && configured == EffectEvent.ApproveEffect));
}

/// <summary>A formula operand reference: MASTER/DETAIL/TABLE/TARGET source or a constant.</summary>
public sealed record EffectSourceRef(string Scope, string? Table, string? Field, string? Constant);

/// <summary>A closed arithmetic term (coef is +1 / -1 only; no other operators are legal).</summary>
public sealed record EffectTerm(string Field, int Coef);

/// <summary>One match key: target column located via a registered FIELD_RELATION effect edge.</summary>
public sealed record EffectMatchItem(string TargetColumn, EffectSourceRef Source);

/// <summary>One formula row: the minimal execution unit of a formula effect.</summary>
public sealed record EffectOpPlan(
    int OpSeq,
    string TargetTable,
    string TargetField,
    string OpCode,
    EffectSourceRef Source,
    string? SourceAgg,
    IReadOnlyList<EffectTerm>? Terms,
    IReadOnlyList<EffectMatchItem>? Match,
    JsonElement? Condition,
    string? Remark);

/// <summary>One configured action: effect key + execution parameters + optional formula rows.</summary>
public sealed record EffectActionPlan(
    int Seq,
    string EventCode,
    string EffectKey,
    string? EffectName,
    bool Enabled,
    string FailMode,
    JsonElement? Condition,
    JsonElement? Params,
    JsonElement? Reverse,
    IReadOnlyList<EffectOpPlan> Ops);

/// <summary>One configured validation rule (failed validation always blocks).</summary>
public sealed record EffectValidationPlan(
    int Seq,
    string Stage,
    string ValidationKey,
    bool Enabled,
    JsonElement Params,
    string? Message);

/// <summary>一张参与效果/校验执行的明细表：表名 + 明细侧关联列（按主表主键顺序；空时按同名列约定）。</summary>
public sealed record EffectDetailTable(string TableId, IReadOnlyList<string> ForeignKeyColumns);

/// <summary>Fully parsed per-module effect plan used by the pipeline for one event execution.</summary>
public sealed record ModuleEffectPlan(
    int ModuleId,
    string? MasterTable,
    string? DetailTable,
    string? DefinitionVersion,
    IReadOnlyList<string> MasterPkOrder,
    IReadOnlyList<EffectActionPlan> Actions,
    IReadOnlyList<EffectValidationPlan> Rules,
    /// <summary>模块的全部明细表；旧构造（测试/旧快照）为 null，按 DetailTable 单表回落。</summary>
    IReadOnlyList<EffectDetailTable>? DetailTables = null)
{
    /// <summary>生效的明细表清单：优先 DetailTables；为空时按 DetailTable 单表回落（关联列按同名列约定）。</summary>
    public IReadOnlyList<EffectDetailTable> EffectiveDetailTables =>
        DetailTables is { Count: > 0 }
            ? DetailTables
            : string.IsNullOrWhiteSpace(DetailTable)
                ? []
                : [new EffectDetailTable(DetailTable!.Trim(), MasterPkOrder)];

    /// <summary>
    /// 解析本次语句/校验作用的明细表：显式表名必须属于模块明细表（fail-closed）；
    /// 未显式给出时仅当模块恰好有一张明细表才回落，多明细表必须显式指定，绝不静默取首表。
    /// </summary>
    public EffectDetailTable ResolveDetailTable(string? requested, string context)
    {
        var detailTables = EffectiveDetailTables;
        var table = requested?.Trim();
        if (!string.IsNullOrEmpty(table))
        {
            foreach (var item in detailTables)
                if (item.TableId.Equals(table, StringComparison.OrdinalIgnoreCase))
                    return item;
            throw new EffectConfigException($"{context}：明细表 '{table}' 不属于模块 {ModuleId} 的明细表。");
        }
        if (detailTables.Count == 0)
            throw new EffectConfigException($"{context} 需要明细表，但模块没有配置任何明细表（模块形态不足）。");
        if (detailTables.Count == 1)
            return detailTables[0];
        throw new EffectConfigException(
            $"{context}：模块存在多张明细表（{string.Join("、", detailTables.Select(item => item.TableId))}），必须显式指定明细表。");
    }

    /// <summary>
    /// 服务型效果处理器使用的明细表：读取 PARAM_STRUCT 的可选 <c>detailTable</c>；
    /// 显式指定时必须属于模块明细表，未指定时单明细表回落、多明细表 fail-closed（不静默取首表）。
    /// </summary>
    public EffectDetailTable ResolveServiceDetailTable(JsonElement? parameters, string context)
        => ResolveDetailTable(ReadDetailTableParameter(parameters, context), context);

    /// <summary>读取服务型效果参数里可选的 <c>detailTable</c>；出现但为空/非字符串视为配置错误。</summary>
    public static string? ReadDetailTableParameter(JsonElement? parameters, string context)
    {
        if (parameters is not { ValueKind: JsonValueKind.Object } root
            || !root.TryGetProperty("detailTable", out var value)
            || value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return null;
        }
        if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))
            throw new EffectConfigException($"{context}.detailTable 必须是非空字符串。");
        return value.GetString()!.Trim();
    }
}

/// <summary>
/// Whether an action step executed, was skipped or failed. Skipped is reported separately
/// from "ran but matched no rows": a configuration that never fires and one that fires
/// against an empty target set are different defects, and a report that conflates them
/// cannot tell the configurator what to fix.
/// </summary>
public enum EffectStepOutcome
{
    Ran,
    Skipped,
    Failed,
}

/// <summary>One target column whose value changed (simulation trace only).</summary>
public sealed record EffectColumnChange(string Name, string? Before, string? After);

/// <summary>One target row located by a formula op (simulation trace only).</summary>
public sealed record EffectRowChange(string Identity, IReadOnlyList<EffectColumnChange> Columns);

/// <summary>Per-formula-row trace (simulation trace only; service effects report none).</summary>
public sealed record EffectOpTrace(
    int OpSeq,
    string TargetTable,
    string TargetField,
    string OpCode,
    int RowsAffected,
    IReadOnlyList<EffectRowChange> Changes);

/// <summary>Outcome of executing one action step inside the pipeline.</summary>
public sealed record EffectStepResult(
    int Seq,
    string EffectKey,
    bool Success,
    string? Warning,
    int RowsAffected,
    // The extra members default to the historical shape so existing call sites and their
    // assertions keep compiling and keep passing unchanged.
    EffectStepOutcome Outcome = EffectStepOutcome.Ran,
    string? SkipReason = null,
    bool ConditionMatched = true,
    IReadOnlyList<EffectOpTrace>? Ops = null);

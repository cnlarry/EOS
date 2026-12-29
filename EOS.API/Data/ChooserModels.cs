using EOS.API.Models;

namespace EOS.API.Data;

public sealed record FormChooserColumn(string Key, string Label, string DataType, string? DisplayFormat);
/// <summary>
/// 表单选择器结果。TargetTable 是选择器实际取数的目标表（如 PRODUCT / CLIENT），
/// 前端据此做「按用户 + 目标表」的筛选条件记忆；为空表示本次没有解析到目标表。
/// AppliedMemory 是本次查询按记忆实际套用的筛选条件（未套用为 null），
/// 前端据此回填查询条，不必为应用记忆再发一次同样条件的查询。
/// </summary>
public sealed record FormChooserResult(
    IReadOnlyList<FormChooserColumn> Columns,
    IReadOnlyList<IReadOnlyDictionary<string, object?>> Rows,
    int Total,
    string? TargetTable = null,
    ChooserMemoryResponse? AppliedMemory = null);

internal sealed record FormChooserColumnRow(
    string Key, string Label, string DataType, bool IsCost, bool IsSecrecy, int OrderIndex, bool IsVisible, string? DisplayFormat,
    bool SelectedByUser = false, int? UserOrderIndex = null, bool SelectedByDefault = false, bool IsPrimaryKey = false);

/// <summary>
/// 选择器显示列选择逻辑（与数据库解耦，便于单元测试）。
/// 规则：剔除不可见、成本/保密（无权限时）与禁止查看字段；最多返回 max 列；保持输入顺序。
/// 不可见列仍留在解析白名单（CHOOSE_FILTER 可引用），只是不作为显示列。
/// </summary>
internal static class ChooserColumnSelector
{
    public static IReadOnlyList<FormChooserColumn> Select(
        IReadOnlyList<FormChooserColumnRow> rows,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedFields,
        int max = 6) =>
        rows
            .Where(row => row.IsVisible)
            .Where(row => !row.IsCost || canViewCost)
            .Where(row => !row.IsSecrecy || canViewSecrecy)
            .Where(row => !deniedFields.Contains(row.Key))
            .Take(max)
            .Select(row => new FormChooserColumn(row.Key, row.Label, row.DataType, row.DisplayFormat))
            .ToArray();
}

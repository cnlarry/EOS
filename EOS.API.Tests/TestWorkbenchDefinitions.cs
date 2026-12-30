using EOS.API.Models;

namespace EOS.API.Tests;

/// <summary>测试夹具用的明细表构造：把旧"单明细表名 + 字段集"写法装箱成多明细模型的 DetailTables 条目。</summary>
internal static class TestWorkbenchDefinitions
{
    public static WorkbenchDetailTableDefinition Detail(
        int moduleId,
        string tableId,
        IReadOnlyList<WorkbenchField>? fields = null,
        string? detailNoFields = null,
        bool detailNoSave = false) =>
        new(moduleId, tableId, 10, null, string.Empty, [], detailNoFields ?? string.Empty,
            detailNoSave, null, false, tableId, fields ?? []);
}

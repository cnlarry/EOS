using System.Data;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Forms;

/// <summary>
/// 读取模块级表单版式：表里有行即「已定制」（该表在表单上的字段集完全由版式行决定），
/// 无行则视为「未定制」——字段按元数据顺序原样渲染（字段级 `FIELDS.FORM_*` 已退役，不再据其推导）。
///
/// 定制判定按「模块 × 表」分别进行：主表有行则主表已定制、明细有行则明细已定制。
/// 不能按「该模块有没有任何行」统一判定——只有明细行的模块会把主表字段整批判成
/// 「未加入表单」而全部消失。
/// </summary>
internal static class FormLayoutReader
{
    public static async Task<FormLayoutDefinition> ReadAsync(
        SqlConnection connection,
        int moduleId,
        string masterTable,
        IReadOnlyList<string> detailTables,
        CancellationToken token)
    {
        var tabs = await ReadTabsAsync(connection, moduleId, token);
        var rowsByTable = await ReadLayoutRowsAsync(connection, moduleId, token);

        var masterCustomized = rowsByTable.ContainsKey(masterTable);

        IReadOnlyList<FormLayoutRow> masterRows;
        if (masterCustomized)
        {
            masterRows = rowsByTable[masterTable].OrderBy(row => row.OrderNo).ToList();
        }
        else
        {
            // 无版式行 = 未定制：返回空版式，字段按元数据顺序原样渲染（不再按字段级配置推导）。
            // 模块级版式是唯一真源，字段级 FORM_* 配置已退休。
            masterRows = [];
        }

        // 每张明细表各读各的版式行（MODULE_FORM_LAYOUT.T_ID 即表名）：有行 = 已定制，无行 = 未定制
        var detailSections = new List<FormDetailTableLayout>();
        foreach (var detailTable in detailTables.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!rowsByTable.ContainsKey(detailTable))
            {
                continue;
            }
            var rows = rowsByTable[detailTable]
                .OrderBy(row => row.OrderNo)
                .Select(row => new FormDetailLayoutRow(row.Key, row.OrderNo, row.Hidden, row.CellGroup, row.CellRole, row.CellTitle))
                .ToList();
            detailSections.Add(new FormDetailTableLayout(detailTable, rows, Customized: true));
        }
        var firstDetail = detailTables.Count > 0 ? detailTables[0] : null;
        var firstSection = firstDetail is null
            ? null
            : detailSections.FirstOrDefault(section => section.TableId.Equals(firstDetail, StringComparison.OrdinalIgnoreCase));
        var detailRows = firstSection?.Rows ?? [];
        var detailCustomized = firstSection?.Customized ?? false;

        return new FormLayoutDefinition(tabs, masterRows, detailRows, masterCustomized, detailCustomized, detailSections);
    }

    private static async Task<IReadOnlyList<FormTabDefinition>> ReadTabsAsync(
        SqlConnection connection, int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT TAB_NO, LTRIM(RTRIM(ISNULL(TAB_TITLE,''))), LAYOUT_COLUMNS
            FROM dbo.MODULE_FORM_TAB WITH (NOLOCK)
            WHERE M_IDX=@ModuleId ORDER BY TAB_NO;
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var tabs = new List<FormTabDefinition>();
        while (await reader.ReadAsync(token))
        {
            var title = reader.GetString(1);
            // 页签级布局列数：库内 NOT NULL DEFAULT 4（迁移 322），读取侧仍容一次 NULL——
            // 只有"直改库/异常数据"才会碰上，交由 FormLayoutDerivation.ResolveTabColumns 兜底
            var columns = reader.IsDBNull(2) ? (int?)null : reader.GetByte(2);
            tabs.Add(new FormTabDefinition(reader.GetInt32(0), title.Length == 0 ? "默认" : title, columns));
        }
        return tabs;
    }

    private static async Task<Dictionary<string, List<FormLayoutRow>>> ReadLayoutRowsAsync(
        SqlConnection connection, int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(T_ID)), LTRIM(RTRIM(F_ID)), TAB_NO, ORDER_NO, SPAN, ROW_SPAN, NEW_LINE,
                   SECTION_ID, CELL_GROUP, CELL_ROLE, IS_HIDDEN, CELL_TITLE
            FROM dbo.MODULE_FORM_LAYOUT WITH (NOLOCK)
            WHERE M_IDX=@ModuleId
            ORDER BY T_ID, ORDER_NO, F_ID;
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var rows = new Dictionary<string, List<FormLayoutRow>>(StringComparer.OrdinalIgnoreCase);
        while (await reader.ReadAsync(token))
        {
            var table = reader.GetString(0);
            var row = new FormLayoutRow(
                reader.GetString(1),
                reader.GetInt32(2),
                reader.GetInt32(3),
                reader.GetByte(4),
                reader.GetByte(5),
                reader.GetBoolean(6),
                reader.IsDBNull(7) ? null : reader.GetString(7).Trim(),
                reader.IsDBNull(8) ? null : reader.GetString(8).Trim(),
                reader.GetByte(9),
                reader.GetBoolean(10),
                reader.IsDBNull(11) ? null : reader.GetString(11).Trim());
            if (!rows.TryGetValue(table, out var list))
            {
                list = [];
                rows[table] = list;
            }
            list.Add(row);
        }
        return rows;
    }

}

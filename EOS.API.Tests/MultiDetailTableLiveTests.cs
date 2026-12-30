using EOS.API.Data;
using EOS.API.Models;
using Microsoft.Data.SqlClient;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 多明细表模型 P2 的核心读写形态：定义里的 DetailTables 清单驱动读取按表分区，
/// 关联列以 FOREIGN_KEY 声明的明细侧列清单为准，旧快照缺失 DetailTables 时按单明细投影回落。
/// </summary>
[Collection("live-database")]
public sealed class MultiDetailTableLiveTests
{
    private static readonly string? ConnectionString = Environment.GetEnvironmentVariable("MSSQL_ERP_CONN");

    private static FormFieldDefinition Field(string key, string label, bool primaryKey = false) =>
        new(key, label, "nvarchar", 100, null, false, null, null, null, false, true, false, false, null,
            [], primaryKey, false, false, false, false, false, null);

    private static WorkbenchDefinition MultiDefinition(string masterTable, params WorkbenchDetailTableDefinition[] tables) => new(
        ModuleId: 1, Title: "多明细读验证", MasterTable: masterTable,
        DetailTable: tables.Length > 0 ? tables[0].TableId : null, MasterFields: [], DetailFields: [],
        DefaultSort: null, HasAdd: false, HasEdit: false, DetailNoSave: false,
        MasterPkOrder: ["DEPOT_ID"], DetailNoFields: "", HasWorkflow: false,
        UserId: "ADMIN", ExecTag: "A",
        FilterFieldKeys: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DetailTables: tables);

    [Fact]
    public void 生效明细表_优先声明_旧快照回落单明细投影()
    {
        var first = new WorkbenchDetailTableDefinition(1, "D1", 10, "页签一", "FK1", ["FK1"], "PRO_NO", true, null, false, "D1");
        var second = new WorkbenchDetailTableDefinition(1, "D2", 20, "页签二", "FK2", ["FK2"], null, false, null, true, "D2");
        var effective = WorkbenchCommandHandler.EffectiveDetailTables(MultiDefinition("M", first, second));
        Assert.Equal(2, effective.Count);
        Assert.Equal(["D1", "D2"], effective.Select(table => table.TableId).ToArray());

        // 旧快照只有模块级单明细投影：按主表主键同名列合成一张明细表
        var legacy = new WorkbenchDefinition(
            ModuleId: 1, Title: "旧快照", MasterTable: "M", DetailTable: "LEGACY_D",
            MasterFields: [], DetailFields: [new WorkbenchField("PRO_NO", "料号", "nvarchar", 80, null, true)],
            DefaultSort: null, HasAdd: true, HasEdit: true, DetailNoSave: true,
            MasterPkOrder: ["PRO_NO", "EDITION"], DetailNoFields: "PRO_NO", HasWorkflow: false,
            UserId: "ADMIN", ExecTag: "A",
            FilterFieldKeys: new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        var legacyTables = WorkbenchCommandHandler.EffectiveDetailTables(legacy);
        var legacyTable = Assert.Single(legacyTables);
        Assert.Equal("LEGACY_D", legacyTable.TableId);
        Assert.Equal(["PRO_NO", "EDITION"], legacyTable.ForeignKeyColumns);
        Assert.True(legacyTable.DetailNoSave);
        Assert.Equal("PRO_NO", legacyTable.DetailNoFields);
        Assert.Single(legacyTable.Fields!);
    }

    [Fact]
    public void 关联列按主键数校验_字段集按表取()
    {
        var table = new WorkbenchDetailTableDefinition(1, "D1", 10, "页签一", "FK1;FK2", ["FK1", "FK2"], null, false, null, false, "D1");
        Assert.Equal(["FK1", "FK2"], WorkbenchCommandHandler.DetailForeignKeyColumns(table, ["PK1", "PK2"]));
        // 声明列数与主键列数不一致时回落同名主键列（fail-closed 到旧口径，不拼接半截条件）
        var mismatched = table with { ForeignKeyColumns = ["FK1"] };
        Assert.Equal(["PK1", "PK2"], WorkbenchCommandHandler.DetailForeignKeyColumns(mismatched, ["PK1", "PK2"]));

        var fields = new[] { Field("COL1", "列一") };
        var form = new FormDefinition(1, "t", "M", "D1", false, false, "view", [], fields,
            ["PK1", "PK2"], "", "",
            DetailTables:
            [
                new FormDetailTableDefinition(1, "D1", 10, null, "FK1;FK2", ["FK1", "FK2"], null, false, null, false, "D1", fields),
            ]);
        Assert.Equal("COL1", Assert.Single(WorkbenchCommandHandler.DetailFormFields(form, "d1")).Key);
        Assert.Empty(WorkbenchCommandHandler.DetailFormFields(form, "OTHER"));
    }

    [Fact]
    public async Task 读取记录_按明细表返回各自行集()
    {
        if (string.IsNullOrWhiteSpace(ConnectionString))
        {
            throw new InvalidOperationException("真库集成测试需要 MSSQL_ERP_CONN；未配置即失败（无连接跳过≠已验证）。");
        }
        await using var connection = new SqlConnection(ConnectionString);
        await connection.OpenAsync();
        string? depotId = null;
        await using (var command = new SqlCommand("""
            SELECT TOP 1 LTRIM(RTRIM(l.DEPOT_ID))
            FROM dbo.DEPOT_LOCATION l
            JOIN dbo.DEPOT d ON d.DEPOT_ID = l.DEPOT_ID
            ORDER BY l.DEPOT_ID;
            """, connection))
        {
            depotId = await command.ExecuteScalarAsync() as string;
        }
        Assert.False(string.IsNullOrWhiteSpace(depotId), "夹具前提：库别位置表至少有一行。");
        var locationCount = await CountAsync(connection, "DEPOT_LOCATION", depotId!);
        var productCount = await CountAsync(connection, "DEPOT_PRODUCT_LOCATION", depotId!);
        Assert.True(locationCount > 0);

        var connections = AssistantActionTestHarness.Connections(ConnectionString!);
        var handler = AssistantActionTestHarness.CommandHandler(
            connections, ConnectionString!, AssistantActionTestHarness.AuditWriter(connections));
        var locationTable = new WorkbenchDetailTableDefinition(1, "DEPOT_LOCATION", 10, "库位", "DEPOT_ID", ["DEPOT_ID"], null, false, null, false, "库位", []);
        var productTable = new WorkbenchDetailTableDefinition(1, "DEPOT_PRODUCT_LOCATION", 20, "料号库位", "DEPOT_ID", ["DEPOT_ID"], null, false, null, false, "料号库位", []);
        var definition = MultiDefinition("DEPOT", locationTable, productTable);
        var locationFields = new[] { Field("DEPOT_ID", "库别", primaryKey: true), Field("LOCATION_NO", "库位") };
        var productFields = new[] { Field("DEPOT_ID", "库别", primaryKey: true), Field("PRO_NO", "料号") };
        var form = new FormDefinition(1, "t", "DEPOT", "DEPOT_LOCATION", false, false, "view", [], locationFields,
            ["DEPOT_ID"], "", "",
            DetailTables:
            [
                new FormDetailTableDefinition(1, "DEPOT_LOCATION", 10, "库位", "DEPOT_ID", ["DEPOT_ID"], null, false, null, false, "库位", locationFields),
                new FormDetailTableDefinition(1, "DEPOT_PRODUCT_LOCATION", 20, "料号库位", "DEPOT_ID", ["DEPOT_ID"], null, false, null, false, "料号库位", productFields),
            ]);

        var read = await handler.GetRecordAsync(definition, form, [depotId!], null, CancellationToken.None);

        Assert.Equal(RecordAccessStatus.Ok, read.Status);
        Assert.NotNull(read.Bundle);
        Assert.Equal(2, read.Bundle!.DetailTables.Count);
        Assert.Equal("DEPOT_LOCATION", read.Bundle.DetailTables[0].TableId);
        Assert.Equal("DEPOT_PRODUCT_LOCATION", read.Bundle.DetailTables[1].TableId);
        Assert.Equal(locationCount, read.Bundle.DetailTables[0].Rows.Count);
        Assert.Equal(productCount, read.Bundle.DetailTables[1].Rows.Count);
    }

    private static async Task<int> CountAsync(SqlConnection connection, string table, string depotId)
    {
        await using var command = new SqlCommand($"SELECT COUNT(*) FROM dbo.[{table}] WHERE DEPOT_ID=@DepotId;", connection);
        command.Parameters.AddWithValue("@DepotId", depotId);
        return Convert.ToInt32(await command.ExecuteScalarAsync());
    }
}

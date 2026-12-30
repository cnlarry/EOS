using System.Text.Json;
using EOS.API.Data;
using EOS.API.Features.Assistant.Actions;
using EOS.API.Models;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 助手记录动作的多明细表参数契约：detail_tables 按表明细写入，旧 details 契约继续落首张明细表。
/// </summary>
public sealed class AssistantActionArgumentsTests
{
    private static JsonElement Args(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static WorkbenchDefinition MultiDefinition() => new(
        1606, "客户订单", "COP_ORDER_M", "COP_ORDER_D",
        MasterFields: [], DetailFields: [], DefaultSort: null, HasAdd: true, HasEdit: true,
        DetailNoSave: false, MasterPkOrder: ["ORDER_NO"], DetailNoFields: string.Empty, HasWorkflow: false,
        DetailTables:
        [
            new WorkbenchDetailTableDefinition(1606, "COP_ORDER_D", 10, "订单明细", "ORDER_NO",
                ["ORDER_NO"], null, false, null, false, "订单明细", []),
            new WorkbenchDetailTableDefinition(1606, "COP_ORDER_FEE", 20, "费用明细", "ORDER_NO",
                ["ORDER_NO"], null, false, null, false, "费用明细", []),
        ]);

    [Fact]
    public void Parse_Accepts_DetailTables_Per_Table()
    {
        var request = AssistantRecordActionArguments.TryParse(Args("""
            {
              "module_id": 1606,
              "action": "update",
              "rows": [{
                "keys": ["DD001"],
                "detail_tables": [
                  { "table_id": "COP_ORDER_D", "rows": [{ "PRO_NO": "P001", "QTY": 2 }], "serials": ["1"] },
                  { "table_id": "COP_ORDER_FEE", "rows": [{ "FEE_NO": "F01", "FEE_AMT": true }], "serials": ["2"] }
                ]
              }]
            }
            """), out var error);

        Assert.Equal(string.Empty, error);
        Assert.NotNull(request);
        var row = Assert.Single(request!.Rows);
        Assert.Null(row.Details);
        Assert.Equal(2, row.DetailTables!.Count);
        var order = row.DetailTables![0];
        Assert.Equal("COP_ORDER_D", order.TableId);
        Assert.Equal("2", order.Rows![0]["QTY"]);
        Assert.Equal(["1"], order.Serials!.Select(value => value ?? string.Empty));
        var fee = row.DetailTables![1];
        Assert.Equal("F01", fee.Rows![0]["FEE_NO"]);
        Assert.Equal("1", fee.Rows![0]["FEE_AMT"]);
    }

    [Fact]
    public void Parse_Rejects_Malformed_DetailTables()
    {
        var duplicate = Args("""
            {"action":"update","rows":[{"detail_tables":[{"table_id":"D1"},{"table_id":"d1"}]}]}
            """);
        var error = AssistantRecordActionArguments.TryParse(duplicate, out var message);
        Assert.Null(error);
        Assert.Contains("重复", message);

        var missing = Args("""{"action":"update","rows":[{"detail_tables":[{"rows":[]}]}]}""");
        Assert.Null(AssistantRecordActionArguments.TryParse(missing, out var missingMessage));
        Assert.Contains("table_id", missingMessage);

        var mixed = Args("""
            {"action":"update","rows":[{"details":[{"A":"1"}],"detail_tables":[{"table_id":"D1","rows":[{"B":"1"}]}]}]}
            """);
        Assert.Null(AssistantRecordActionArguments.TryParse(mixed, out var mixedMessage));
        Assert.Contains("二选一", mixedMessage);
    }

    [Fact]
    public void BuildDetailTables_Maps_PerTable_And_Legacy_FirstTable()
    {
        var definition = MultiDefinition();
        var perTable = AssistantRecordActionService.BuildDetailTables(definition, new AssistantActionRow(
            ["DD001"], null, null, null,
            [
                new AssistantActionDetailTable("COP_ORDER_D", [new Dictionary<string, string?> { ["PRO_NO"] = "P001" }], ["1"]),
                new AssistantActionDetailTable("COP_ORDER_FEE", [new Dictionary<string, string?> { ["FEE_NO"] = "F01" }], null),
            ]));
        Assert.Equal(["COP_ORDER_D", "COP_ORDER_FEE"], perTable!.Select(item => item.TableId));
        Assert.Equal(["1"], perTable[0].Serials!.Select(value => value ?? string.Empty));
        Assert.Equal("F01", perTable[1].Rows![0]["FEE_NO"]);

        var legacy = AssistantRecordActionService.BuildDetailTables(definition, new AssistantActionRow(
            ["DD001"], null,
            [new Dictionary<string, string?> { ["PRO_NO"] = "P002" }], ["3"]));
        var single = Assert.Single(legacy!);
        Assert.Equal("COP_ORDER_D", single.TableId);
        Assert.Equal("P002", single.Rows![0]["PRO_NO"]);
        Assert.Equal(["3"], single.Serials!.Select(value => value ?? string.Empty));
    }

    [Fact]
    public void Canonicalize_Distinguishes_DetailTables_And_Is_Order_Independent()
    {
        var request = new AssistantActionRequest(1606, AssistantRecordActionKind.Update,
            [new AssistantActionRow(["DD001"])]);
        var a = request.Rows[0] with
        {
            DetailTables =
            [
                new AssistantActionDetailTable("D1", [new Dictionary<string, string?> { ["A"] = "1" }]),
                new AssistantActionDetailTable("D2", [new Dictionary<string, string?> { ["B"] = "2" }]),
            ],
        };
        var reordered = request.Rows[0] with
        {
            DetailTables =
            [
                new AssistantActionDetailTable("D2", [new Dictionary<string, string?> { ["B"] = "2" }]),
                new AssistantActionDetailTable("D1", [new Dictionary<string, string?> { ["A"] = "1" }]),
            ],
        };
        var changed = request.Rows[0] with
        {
            DetailTables =
            [
                new AssistantActionDetailTable("D1", [new Dictionary<string, string?> { ["A"] = "9" }]),
                new AssistantActionDetailTable("D2", [new Dictionary<string, string?> { ["B"] = "2" }]),
            ],
        };

        Assert.Equal(
            AssistantActionIdempotency.Canonicalize(request, a),
            AssistantActionIdempotency.Canonicalize(request, reordered));
        Assert.NotEqual(
            AssistantActionIdempotency.Canonicalize(request, a),
            AssistantActionIdempotency.Canonicalize(request, changed));
    }
}

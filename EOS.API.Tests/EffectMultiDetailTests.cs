using System.Text.Json;
using EOS.API.Data.Effects;
using EOS.API.Data.Effects.ServiceEffectHandlers;
using EOS.API.Data.Effects.ValidationChecks;
using EOS.API.Models;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 多明细表下的效果/校验作用表解析：显式表名必须属于模块明细表，未显式给出时只有单明细模块
/// 才回落唯一明细表，多明细模块一律 fail-closed（不静默取首表）。
/// </summary>
public class EffectMultiDetailTests
{
    private static WorkbenchDefinition MultiDefinition(JsonElement? actions = null) => new(
        1607, "多明细单据", "DOC_M",
        Array.Empty<WorkbenchField>(),
        null, true, true, false, ["DOC_TYPE", "DOC_NO"], string.Empty,
        HasWorkflow: false, DefinitionVersion: "v1", BusinessActions: actions,
        DetailTables:
        [
            new WorkbenchDetailTableDefinition(1607, "DOC_D1", 10, "明细一", "DOC_TYPE;DOC_NO",
                ["DOC_TYPE", "DOC_NO"], null, false, null, false, "DOC_D1", Array.Empty<WorkbenchField>()),
            new WorkbenchDetailTableDefinition(1607, "DOC_D2", 20, "明细二", "FK_TYPE;FK_NO",
                ["FK_TYPE", "FK_NO"], null, false, null, false, "DOC_D2", Array.Empty<WorkbenchField>()),
        ]);

    private static ModuleEffectPlan MultiPlan() => new(
        1607, "DOC_M", "DOC_D1", "v1", ["DOC_TYPE", "DOC_NO"],
        Array.Empty<EffectActionPlan>(), Array.Empty<EffectValidationPlan>(),
        [
            new EffectDetailTable("DOC_D1", ["DOC_TYPE", "DOC_NO"]),
            new EffectDetailTable("DOC_D2", ["FK_TYPE", "FK_NO"]),
        ]);

    [Fact]
    public void Loader_读取全部明细表_无明细表定义不给表()
    {
        var loader = new EffectPlanLoader();
        var multi = loader.Load(MultiDefinition());
        Assert.Equal(2, multi.DetailTables!.Count);
        Assert.Equal("DOC_D2", multi.EffectiveDetailTables[1].TableId);
        Assert.Equal(["FK_TYPE", "FK_NO"], multi.EffectiveDetailTables[1].ForeignKeyColumns);

        var withoutDetails = loader.Load(MultiDefinition() with { DetailTables = null });
        Assert.Empty(withoutDetails.EffectiveDetailTables);
    }

    [Fact]
    public void ResolveDetailTable_单表回落_多表必须显式指定()
    {
        var multi = MultiPlan();
        Assert.Equal("DOC_D2", multi.ResolveDetailTable("doc_d2", "测试").TableId);

        var implicitError = Assert.Throws<EffectConfigException>(() => multi.ResolveDetailTable(null, "测试"));
        Assert.Contains("必须显式指定明细表", implicitError.Message);

        var invalidError = Assert.Throws<EffectConfigException>(() => multi.ResolveDetailTable("DOC_X", "测试"));
        Assert.Contains("不属于模块", invalidError.Message);

        var single = new ModuleEffectPlan(1607, "DOC_M", "DOC_D1", "v1", ["DOC_TYPE", "DOC_NO"],
            [], [], [new EffectDetailTable("DOC_D1", ["DOC_TYPE", "DOC_NO"])]);
        Assert.Equal("DOC_D1", single.ResolveDetailTable(null, "测试").TableId);
    }

    [Fact]
    public void Formula_DETAIL来源按显式表解析并按登记关联列定单据范围()
    {
        var executor = new EffectFormulaExecutor();
        var op = new EffectOpPlan(
            1, "DOC_D2", "FLAG", "ASSIGN",
            new EffectSourceRef("DETAIL", "DOC_D2", "QTY", null),
            null, null,
            [new EffectMatchItem("PRO_NO", new EffectSourceRef("DETAIL", null, "PRO_NO", null))],
            null, null);

        var (sql, _) = executor.BuildUpdate(op, MultiPlan(), ["T1", "N1"]);

        Assert.Contains("FROM dbo.[DOC_D2] D", sql);
        Assert.Contains("EXISTS (SELECT 1 FROM dbo.[DOC_D2] D WHERE", sql);
        // 第二张明细登记了不同的关联列：单据范围按 FK 列映射回主表主键，不按同名列假设
        Assert.Contains("D.[FK_TYPE] = M.[DOC_TYPE] AND D.[FK_NO] = M.[DOC_NO]", sql);
    }

    [Fact]
    public void Formula_多明细模块DETAIL来源未指定表时fail_closed()
    {
        var executor = new EffectFormulaExecutor();
        var op = new EffectOpPlan(
            1, "DOC_M", "FLAG", "ASSIGN",
            new EffectSourceRef("DETAIL", null, "QTY", null),
            null, null,
            [new EffectMatchItem("PRO_NO", new EffectSourceRef("DETAIL", null, "PRO_NO", null))],
            null, null);

        var error = Assert.Throws<EffectConfigException>(() => executor.BuildUpdate(op, MultiPlan(), ["T1", "N1"]));
        Assert.Contains("必须显式指定明细表", error.Message);
    }

    [Fact]
    public void 条件明细别名_多明细显式分表_未指定fail_closed()
    {
        var plan = MultiPlan();
        var joins = new List<(string Alias, EffectDetailTable Detail)>();
        Assert.Equal("D", EffectPipeline.DetailAlias(plan, "DOC_D1", joins));
        Assert.Equal("D1", EffectPipeline.DetailAlias(plan, "DOC_D2", joins));
        Assert.Equal("D", EffectPipeline.DetailAlias(plan, "DOC_D1", joins));
        Assert.Equal(2, joins.Count);
        Assert.Throws<EffectConfigException>(() => EffectPipeline.DetailAlias(plan, null, joins));
    }

    [Fact]
    public void DuplicateCheck_多明细within_doc须显式detailTable()
    {
        var plan = MultiPlan();
        var implicitParams = JsonDocument.Parse("""{"mode":"within-doc","keyFields":["PRO_NO"]}""").RootElement.Clone();
        var error = Assert.Throws<EffectConfigException>(() =>
            DuplicateCheck.BuildDuplicateCheckSql(plan, implicitParams, ["T1", "N1"]));
        Assert.Contains("必须显式指定明细表", error.Message);

        var explicitParams = JsonDocument.Parse(
            """{"mode":"within-doc","keyFields":["PRO_NO"],"detailTable":"DOC_D2"}""").RootElement.Clone();
        var compiled = DuplicateCheck.BuildDuplicateCheckSql(plan, explicitParams, ["T1", "N1"]);
        Assert.Contains("FROM dbo.[DOC_D2] D", compiled.Sql);
        Assert.Contains("D.[FK_TYPE] = @mk0 AND D.[FK_NO] = @mk1", compiled.Sql);
    }

    [Fact]
    public void 服务型效果_多明细未指定detailTable时fail_closed_显式指定按二表关联列生成SQL()
    {
        var plan = MultiPlan();
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "TARGET_T", "TARGET_T.KEY", "TARGET_T.VALUE",
            "DOC_M", "DOC_M.DOC_TYPE", "DOC_M.DOC_NO",
            "DOC_D2", "DOC_D2.FK_TYPE", "DOC_D2.FK_NO",
            "DOC_D2.PRO_NO", "DOC_D2.NEW_COL", "DOC_D2.OLD_COL",
        };
        var implicitParams = JsonDocument.Parse("""
            {"targetTable":"TARGET_T","key":{"target":"KEY","source":"PRO_NO"},
             "pairs":[{"column":"VALUE","newField":"NEW_COL","oldField":"OLD_COL"}]}
            """).RootElement.Clone();

        var error = Assert.Throws<EffectConfigException>(() =>
            DetailFieldSyncSpec.Parse(implicitParams, plan, columns));
        Assert.Contains("必须显式指定明细表", error.Message);
        var issues = EffectParamPhysicalValidator.Validate(
            "detail-field-sync", implicitParams.GetRawText(), plan, columns);
        Assert.Contains(issues, issue => issue.Contains("必须显式指定明细表"));

        var explicitParams = JsonDocument.Parse("""
            {"detailTable":"DOC_D2","targetTable":"TARGET_T","key":{"target":"KEY","source":"PRO_NO"},
             "pairs":[{"column":"VALUE","newField":"NEW_COL","oldField":"OLD_COL"}]}
            """).RootElement.Clone();
        var spec = DetailFieldSyncSpec.Parse(explicitParams, plan, columns);
        Assert.Equal("DOC_D2", spec.DetailTable);
        var sql = DetailFieldSyncHandler.BuildUpdateStatement(spec, useNewValues: true);
        Assert.Contains("JOIN dbo.[DOC_D2] D", sql);
        Assert.Contains(
            "JOIN dbo.[DOC_M] M ON D.[FK_TYPE] = M.[DOC_TYPE] AND D.[FK_NO] = M.[DOC_NO]", sql);
    }

    [Fact]
    public void 服务型效果_库存移动显式detailTable按二表关联列生成行集()
    {
        var plan = MultiPlan();
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "DOC_M", "DOC_M.DOC_TYPE", "DOC_M.DOC_NO",
            "DOC_D2", "DOC_D2.FK_TYPE", "DOC_D2.FK_NO",
            "DOC_D2.BILL_DATE", "DOC_D2.DEPOT_ID", "DOC_D2.LOCATION_NO", "DOC_D2.QTY",
        };
        var implicitMove = InventoryMovePlan.Parse(JsonDocument.Parse("""
            {"direction":"IN","fieldMap":{"masterDate":"BILL_DATE","qty":"QTY"}}
            """).RootElement.Clone());
        var error = Assert.Throws<EffectConfigException>(() =>
            implicitMove.BuildRowSet(plan, ["T1", "N1"], columns));
        Assert.Contains("必须显式指定明细表", error.Message);

        var explicitMove = InventoryMovePlan.Parse(JsonDocument.Parse("""
            {"detailTable":"DOC_D2","direction":"IN","fieldMap":{"masterDate":"BILL_DATE","qty":"QTY"}}
            """).RootElement.Clone());
        var rowSet = explicitMove.BuildRowSet(plan, ["T1", "N1"], columns);
        Assert.Contains(
            "FROM dbo.[DOC_M] M JOIN dbo.[DOC_D2] D ON D.[FK_TYPE] = M.[DOC_TYPE] AND D.[FK_NO] = M.[DOC_NO]",
            rowSet.Sql);
    }

    [Fact]
    public void 服务型效果_状态设置明细定位多明细须显式detailTable()
    {
        var plan = MultiPlan();
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "DOC_M", "DOC_M.DOC_TYPE", "DOC_M.DOC_NO",
            "DOC_D2", "DOC_D2.FK_TYPE", "DOC_D2.FK_NO", "DOC_D2.PRO_NO",
            "TARGET_T", "TARGET_T.KEY", "TARGET_T.STATE",
        };
        var implicitParams = JsonDocument.Parse("""
            {"targets":[{"table":"TARGET_T","refs":[{"target":"KEY","source":"PRO_NO"}]}],"state":{"STATE":1}}
            """).RootElement.Clone();
        var error = Assert.Throws<EffectConfigException>(() =>
            SetStateHandler.ValidateParams(implicitParams, plan, columns));
        Assert.Contains("必须显式指定明细表", error.Message);

        var explicitParams = JsonDocument.Parse("""
            {"detailTable":"DOC_D2","targets":[{"table":"TARGET_T","refs":[{"target":"KEY","source":"PRO_NO"}]}],"state":{"STATE":1}}
            """).RootElement.Clone();
        var validation = Record.Exception(() => SetStateHandler.ValidateParams(explicitParams, plan, columns));
        Assert.Null(validation);
        var sql = SetStateHandler.BuildUpdate(
            plan, "TARGET_T",
            new List<(string Target, string Source, bool FromMaster)> { ("KEY", "PRO_NO", false) },
            false, new[] { "[STATE] = 1" }, new[] { "T1", "N1" }, new List<EffectSqlParameter>(),
            plan.ResolveDetailTable("DOC_D2", "测试"));
        Assert.Contains(
            "JOIN dbo.[DOC_M] M ON D.[FK_TYPE] = M.[DOC_TYPE] AND D.[FK_NO] = M.[DOC_NO]", sql);
    }

    [Fact]
    public void ReferenceExists_多明细按显式detailTable解析行表()
    {
        var plan = MultiPlan();
        var implicitCheck = JsonDocument.Parse("""
            {"refTable":"PRODUCT","join":[{"target":"PRO_NO","source":{"scope":"DETAIL","field":"PRO_NO"}}]}
            """).RootElement.Clone();
        var error = Assert.Throws<EffectConfigException>(() =>
            ReferenceExistsCheck.BuildReferenceExistsCheckSql(plan, implicitCheck, ["T1", "N1"]));
        Assert.Contains("必须显式指定明细表", error.Message);

        var explicitCheck = JsonDocument.Parse("""
            {"detailTable":"DOC_D2","refTable":"PRODUCT","join":[{"target":"PRO_NO","source":{"scope":"DETAIL","field":"PRO_NO"}}]}
            """).RootElement.Clone();
        var compiled = ReferenceExistsCheck.BuildReferenceExistsCheckSql(plan, explicitCheck, ["T1", "N1"]);
        Assert.Contains("CROSS JOIN dbo.[DOC_D2] D", compiled.Sql);
        Assert.Contains("D.[FK_TYPE] = @mk0 AND D.[FK_NO] = @mk1", compiled.Sql);
    }
}

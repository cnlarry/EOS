using EOS.API.Data;
using EOS.API.Models;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 数据表/字段维护仓储的输入校验单测（不触库：非法输入在打开连接前即被拒绝）。
/// 数据库行为见 FieldAdminRepositoryIntegrationTests。
/// </summary>
public sealed class FieldAdminRepositoryTests
{
    private static FieldAdminRepository CreateRepository()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:ErpDatabase"] = "Server=localhost;Database=EOS.ERP;Integrated Security=True;Encrypt=True;TrustServerCertificate=True",
            })
            .Build();
        return new FieldAdminRepository(new DbConnectionFactory(config), new WorkbenchDirtyMarker(new DbConnectionFactory(config)),
            new WorkbenchAuditWriter(new DbConnectionFactory(config), new Microsoft.AspNetCore.Http.HttpContextAccessor(), Provider(config),
                Microsoft.Extensions.Options.Options.Create(new EOS.API.Models.AuditSettings())),
            new RestrictedExpressionService(new DbConnectionFactory(config)),
            new WorkbenchIdempotency(),
            NullLogger<FieldAdminRepository>.Instance);
    }

    private static FieldAdminTableInput TableInput(string description = "测试表") => new(description, "P", "TABLE", null);

    private static WorkbenchDefinitionProvider Provider(Microsoft.Extensions.Configuration.IConfiguration config) =>
        new(new DbConnectionFactory(config), NullLogger<WorkbenchDefinitionProvider>.Instance);

    [Theory]
    [InlineData("")]
    [InlineData("bad table")]
    [InlineData("1BAD")]
    [InlineData("A;B")]
    public async Task CreateTable_RejectsInvalidIdentifier(string tableId)
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateTableAsync(new(tableId, TableInput()), "IT", CancellationToken.None));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public async Task CreateTable_RejectsEmptyDescription(string description)
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateTableAsync(new("COMPANY", TableInput(description)), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CreateTable_RejectsInvalidKindAndType()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateTableAsync(new("COMPANY", new("测试", "X", "TABLE", null)), "IT", CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateTableAsync(new("COMPANY", new("测试", "P", "BOGUS", null)), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task GetTable_RejectsInvalidIdentifier()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.GetTableAsync("bad table", CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.GetUnmanagedFieldsAsync("bad table", CancellationToken.None));
    }

    [Fact]
    public async Task CreateField_RejectsInvalidTypeBeforeOpeningConnection()
    {
        var repository = CreateRepository();
        var request = new CreateFieldAdminRequest("COMPANY", "COMPANY_ID", new FieldAdminInput(
            Label: "测试", DataType: "NOT_A_TYPE", Width: 100, Align: null, HeaderAlign: "center", Format: null,
            IsVisible: true, IsDefault: true, IsQueryable: true, IsReadonly: false, IsRequired: false,
            IsCost: false, IsSecrecy: false, DefaultValue: null, VerifyIndex: null, Regex: null, Remark: null,
            BrowseUrl: null, BrowseModuleId: null, OnlyChoose: false, ChooseMultiple: false, ChoosePage: null,
            Choosers: [
                new(false, null, null, null, null, null),
                new(false, null, null, null, null, null),
                new(false, null, null, null, null, null),
                new(false, null, null, null, null, null),
            ],
            CanCopy: true));
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateAsync(request, "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CreateField_RejectsUncompilableRegexBeforeOpeningConnection()
    {
        var repository = CreateRepository();
        var request = new CreateFieldAdminRequest("COMPANY", "COMPANY_ID", FieldInput() with { Regex = "[" });
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateAsync(request, "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CreateField_RejectsOverlongHelpBeforeOpeningConnection()
    {
        var repository = CreateRepository();
        var request = new CreateFieldAdminRequest("COMPANY", "COMPANY_ID", FieldInput() with { Help = new string('说', 1001) });
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateAsync(request, "IT", CancellationToken.None));
    }

    [Fact]
    public void DiffInputs_ReportsHelpChange()
    {
        var before = FieldInput();
        var after = before with { Help = "只允许填写已批准的供应商" };
        var change = FieldAdminRepository.DiffInputs(before, after).Single(item => item.FieldName == "F_HELP");
        Assert.Null(change.OldValue);
        Assert.Equal("只允许填写已批准的供应商", change.NewValue);
    }

    [Fact]
    public void SystemColumnUpdate_AllowsHelpChange()
    {
        var current = FieldInput();
        Assert.Null(FieldAdminRepository.BuildSystemColumnUpdateError(
            current, current with { Help = "经办人说明" }));
    }

    [Fact]
    public async Task CreateUnmanagedFields_RejectsEmptySelection()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateUnmanagedFieldsAsync(new("COMPANY", []), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CreateUnmanagedFields_RejectsInvalidFieldIdentifier()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CreateUnmanagedFieldsAsync(new("COMPANY", ["bad field"]), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CleanupGhostFields_RejectsEmptySelection()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CleanupGhostFieldsAsync(new("COMPANY", []), "IT", CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CleanupGhostFieldsAsync(new("COMPANY", ["   "]), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task CleanupGhostFields_RejectsInvalidIdentifier()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CleanupGhostFieldsAsync(new("bad table", ["COMPANY_ID"]), "IT", CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.CleanupGhostFieldsAsync(new("COMPANY", ["bad field"]), "IT", CancellationToken.None));
    }

    [Fact]
    public async Task RegisterPhysicalTable_RejectsInvalidIdentifier()
    {
        var repository = CreateRepository();
        await Assert.ThrowsAsync<ArgumentException>(
            () => repository.RegisterPhysicalTableAsync(new("bad table"), "IT", CancellationToken.None));
    }

    private static FieldAdminInput FieldInput(
        string label = "测试字段",
        string? format = null,
        bool isVisible = true,
        bool isCost = false,
        int width = 100) => new(
        Label: label, DataType: "nvarchar", Width: width, Align: null, HeaderAlign: "center", Format: format,
        IsVisible: isVisible, IsDefault: true, IsQueryable: true, IsReadonly: false, IsRequired: false,
        IsCost: isCost, IsSecrecy: false, DefaultValue: null, VerifyIndex: null, Regex: null, Remark: null,
        BrowseUrl: null, BrowseModuleId: null, OnlyChoose: false, ChooseMultiple: false, ChoosePage: null,
        Choosers:
        [
            new(true, "CLIENT", "客户", 1401, null, "CLIENT_ID=CLIENT_ID"),
            new(false, null, null, null, null, null),
            new(false, null, null, null, null, null),
            new(false, null, null, null, null, null),
        ],
        CanCopy: true);

    [Fact]
    public void DiffInputs_ReportsOnlyChangedKeys()
    {
        var before = FieldInput();
        var after = FieldInput(label: "新名称", format: "0.##", isCost: true);
        var changes = FieldAdminRepository.DiffInputs(before, after);

        var keys = changes.Select(change => change.FieldName).ToArray();
        Assert.Equal(["DISPLAY_FORMAT", "F_DESC", "IS_COST"], keys);
        Assert.Equal("测试字段", changes.Single(change => change.FieldName == "F_DESC").OldValue);
        Assert.Equal("新名称", changes.Single(change => change.FieldName == "F_DESC").NewValue);
    }

    [Fact]
    public void DiffInputs_NoChanges_YieldsEmpty()
    {
        Assert.Empty(FieldAdminRepository.DiffInputs(FieldInput(), FieldInput()));
    }

    [Fact]
    public void DiffInputs_TrimsWhitespaceAndNormalizesNulls()
    {
        var before = FieldInput();
        var choosers = before.Choosers.ToArray();
        choosers[0] = choosers[0] with { Filter = "  " };
        var after = before with { Choosers = choosers };
        var changes = FieldAdminRepository.DiffInputs(before, after);
        Assert.Empty(changes);
    }

    [Fact]
    public void DescribeInput_FlattensChooserSlots()
    {
        var describe = FieldAdminRepository.DescribeInput(FieldInput());
        // Audit flattening keys are per FIELD_DATASOURCE entry (SERIAL_NO dimension)
        Assert.Equal("1", describe["CHOOSER[1].ACTIVE"]);
        Assert.Equal("CLIENT", describe["CHOOSER[1].SOURCE_T_ID"]);
        Assert.Equal("1401", describe["CHOOSER[1].SOURCE_M_IDX"]);
        Assert.Equal("CLIENT_ID=CLIENT_ID", describe["CHOOSER[1].RETURN_ITEMS"]);
        Assert.Equal("0", describe["CHOOSER[4].ACTIVE"]);
        Assert.Null(describe["CHOOSER[2].SOURCE_T_ID"]);
    }

    [Fact]
    public void DiffTables_ReportsChangedRemark()
    {
        var changes = FieldAdminRepository.DiffTables(
            new FieldAdminTableInput("测试表", "P", "TABLE", "备注A"),
            new FieldAdminTableInput("测试表", "P", "TABLE", "备注B"));
        var change = Assert.Single(changes);
        Assert.Equal("T_REMARK", change.FieldName);
        Assert.Equal("备注A", change.OldValue);
        Assert.Equal("备注B", change.NewValue);
    }

    [Theory]
    [InlineData("APPROVED")]
    [InlineData("approved")]
    [InlineData("FINISHED_BY")]
    [InlineData("CREATED_TIME")]
    [InlineData("MODIFIED_TIME")]
    public async Task Delete_SystemColumn_RejectedBeforeOpeningConnection(string fieldId)
    {
        var repository = CreateRepository();
        var error = await Assert.ThrowsAsync<ArgumentException>(
            () => repository.DeleteAsync("COP_ORDER_M", fieldId, "IT", CancellationToken.None));
        Assert.Contains("系统列不允许删除", error.Message);
    }

    [Fact]
    public void SystemColumnUpdate_AllowsOnlyEditableMembers()
    {
        var current = FieldInput();
        Assert.Null(FieldAdminRepository.BuildSystemColumnUpdateError(
            current, current with { Label = "新名称", Width = 120, Remark = "备注", IsVisible = false }));
    }

    [Theory]
    [InlineData("DataType", "varchar")]
    [InlineData("Regex", "^\\d+$")]
    [InlineData("DefaultValue", "X")]
    public void SystemColumnUpdate_RejectsStructuralChange(string member, string value)
    {
        var current = FieldInput();
        var next = member switch
        {
            "DataType" => current with { DataType = value },
            "Regex" => current with { Regex = value },
            "DefaultValue" => current with { DefaultValue = value },
            _ => current,
        };
        Assert.NotNull(FieldAdminRepository.BuildSystemColumnUpdateError(current, next));
    }

    [Fact]
    public void IsNoOpUpdate_SameContent_IsNoOp()
    {
        var current = FieldInput();
        // 客户端保存成功后可能带着保存前的快照再次提交（重复保存/离开确认保存）：
        // 提交内容与库中一致时必须判为无操作，否则会被乐观锁误报成「内容已被他人修改」
        Assert.True(FieldAdminRepository.IsNoOpUpdate(current, current));
    }

    [Fact]
    public void IsNoOpUpdate_ChangedContent_IsNotNoOp()
    {
        var current = FieldInput();
        Assert.False(FieldAdminRepository.IsNoOpUpdate(current with { DataType = "date" }, current));
        Assert.False(FieldAdminRepository.IsNoOpUpdate(current with { Label = "新名称" }, current));
    }

    [Fact]
    public void IsNoOpUpdate_ComparesOptionsAndSubmittedExpressions()
    {
        var current = FieldInput();
        // 下拉选项不在结构比对里，只在无操作判定里比：只改选项就不是无操作（否则改动会被静默丢弃）
        Assert.False(FieldAdminRepository.IsNoOpUpdate(current with { Options = "O=外含税" }, current));
        // 表达式传 null = 本次不改，仍判无操作
        Assert.True(FieldAdminRepository.IsNoOpUpdate(
            current with { VirtualExpression = null, ConvertFunction = null }, current));
        // 表达式给了值就要比对
        Assert.False(FieldAdminRepository.IsNoOpUpdate(current with { ConvertFunction = "f_get_name" }, current));
    }

    [Fact]
    public void NormalizeInput_NormalizesBoundsByTypeAndRejectsInvalidShapes()
    {
        var numeric = FieldAdminRepository.NormalizeInput(FieldInput() with { DataType = "decimal", MinValue = " 1,000 ", MaxValue = "2000.50" });
        Assert.Equal("1000", numeric.MinValue);
        Assert.Equal("2000.50", numeric.MaxValue);
        var date = FieldAdminRepository.NormalizeInput(FieldInput() with { DataType = "date", MinValue = "2026/01/01" });
        Assert.Equal("2026-01-01", date.MinValue);
        Assert.Throws<ArgumentException>(() => FieldAdminRepository.NormalizeInput(FieldInput() with { DataType = "nvarchar", MinValue = "1" }));
        Assert.Throws<ArgumentException>(() => FieldAdminRepository.NormalizeInput(FieldInput() with { DataType = "int", MinValue = "9", MaxValue = "1" }));
        Assert.Throws<ArgumentException>(() => FieldAdminRepository.NormalizeInput(FieldInput() with { DataType = "int", MinValue = "abc" }));
        Assert.Throws<ArgumentException>(() => FieldAdminRepository.NormalizeInput(FieldInput() with { Placeholder = new string('x', 201) }));
        Assert.Throws<ArgumentException>(() => FieldAdminRepository.NormalizeInput(FieldInput() with { Options = "A=1;A=2" }));
    }

    [Fact]
    public void SystemColumnUpdate_RejectsPermissionAndOptionEnumerationChange()
    {
        var current = FieldInput();
        Assert.NotNull(FieldAdminRepository.BuildSystemColumnUpdateError(
            current, current with { IsRequired = true }));
        Assert.NotNull(FieldAdminRepository.BuildSystemColumnUpdateError(
            current, current with { IsCost = true }));
        Assert.NotNull(FieldAdminRepository.BuildSystemColumnUpdateError(
            current, current with { Options = "O=外含税" }));
    }
}

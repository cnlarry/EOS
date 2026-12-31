using EOS.API.Data;
using EOS.API.Data.Workbench;
using EOS.API.Models;
using Xunit;

namespace EOS.API.Tests;

public sealed class DetailDuplicateGuardTests
{
    private static FormFieldDefinition Field(string key, string dataType = "nvarchar", bool isRequired = false,
        bool isReadonly = false, bool isVirtual = false, string? defaultValue = null) =>
        new(key, key, dataType, 100, null, isRequired, null, null, defaultValue,
            isReadonly, true, false, false, null, [], false, false, isVirtual, false, false, false, null,
            Options: []);

    [Fact]
    public void Duplicate_OnAllWritableFields_WithRowIndexAndMessage()
    {
        var fields = new[] { Field("PRO_NO"), Field("QTY", "decimal"), Field("REMARK", isReadonly: true) };
        var rows = new List<IReadOnlyDictionary<string, object?>>
        {
            new Dictionary<string, object?> { ["PRO_NO"] = "P1", ["QTY"] = 1.0m, ["REMARK"] = "a" },
            new Dictionary<string, object?> { ["PRO_NO"] = "P1", ["QTY"] = 1m, ["REMARK"] = "b" },
        };
        var error = DetailDuplicateGuard.FindDuplicate(fields, rows);
        Assert.NotNull(error);
        Assert.Equal("PRO_NO", error!.Field);
        Assert.Equal("明细表资料重复。", error.Message);
        Assert.Equal("DF_VERIFY_DUPLICATE", error.Code);
        Assert.Equal(1, error.RowIndex);
    }

    [Fact]
    public void Duplicate_IgnoresReadonlyVirtualAndFalseEqualsEmpty()
    {
        var fields = new[] { Field("PRO_NO"), Field("FLAG", "bit"), Field("VIRTUAL", isVirtual: true) };
        var rows = new List<IReadOnlyDictionary<string, object?>>
        {
            new Dictionary<string, object?> { ["PRO_NO"] = "P1", ["FLAG"] = false, ["VIRTUAL"] = "x" },
            new Dictionary<string, object?> { ["PRO_NO"] = "P1", ["FLAG"] = null, ["VIRTUAL"] = "y" },
        };
        Assert.NotNull(DetailDuplicateGuard.FindDuplicate(fields, rows));
    }

    [Fact]
    public void Duplicate_SkipsBlankAndDefaultOnlyRows()
    {
        var fields = new[] { Field("PRO_NO"), Field("QTY", "decimal", defaultValue: "1") };
        var rows = new List<IReadOnlyDictionary<string, object?>>
        {
            new Dictionary<string, object?> { ["PRO_NO"] = "P1", ["QTY"] = 2m },
            new Dictionary<string, object?> { ["PRO_NO"] = "", ["QTY"] = null },
            new Dictionary<string, object?> { ["PRO_NO"] = "", ["QTY"] = 1m },
        };
        Assert.Null(DetailDuplicateGuard.FindDuplicate(fields, rows));
    }
}

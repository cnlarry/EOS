using EOS.API.Data;
using Xunit;

namespace EOS.API.Tests;

/// <summary>字段类型抽象目录单测（ADR-049）：映射、亲和性、字段设置可编辑矩阵。</summary>
public sealed class FieldTypeCatalogTests
{
    [Theory]
    [InlineData("nvarchar", "TEXT")]
    [InlineData("varchar", "TEXT")]
    [InlineData("ntext", "LONG_TEXT")]
    [InlineData("int", "INTEGER")]
    [InlineData("bigint", "INTEGER")]
    [InlineData("smallint", "INTEGER")]
    [InlineData("tinyint", "INTEGER")]
    [InlineData("decimal", "DECIMAL")]
    [InlineData("numeric", "DECIMAL")]
    [InlineData("float", "DECIMAL")]
    [InlineData("money", "DECIMAL")]
    [InlineData("date", "DATE")]
    [InlineData("datetime", "DATETIME")]
    [InlineData("datetime2", "DATETIME")]
    [InlineData("smalldatetime", "DATETIME")]
    [InlineData("time", "TIME")]
    [InlineData("bit", "BOOLEAN")]
    [InlineData("uniqueidentifier", "GUID")]
    [InlineData("String", "TEXT")]
    [InlineData("Integer", "INTEGER")]
    [InlineData("binary", "TEXT")]
    [InlineData("AMOUNT", "AMOUNT")]
    public void Normalize_MapsPhysicalAndPseudoTypesToAbstract(string input, string expected)
    {
        Assert.Equal(expected, FieldTypeCatalog.Normalize(input));
    }

    [Fact]
    public void AbstractCatalog_HasExactlyFourteenCodes()
    {
        Assert.Equal(14, FieldTypeCatalog.All.Count);
        Assert.Equal(14, FieldTypeCatalog.All.Distinct(StringComparer.Ordinal).Count());
        Assert.All(FieldTypeCatalog.All, code => Assert.True(FieldTypeCatalog.IsAbstract(code)));
        Assert.True(FieldTypeCatalog.IsAbstract("amount"));
        Assert.False(FieldTypeCatalog.IsAbstract("nvarchar"));
    }

    [Fact]
    public void NumericRoleFor_DerivesOnlyFromSemanticTypes()
    {
        Assert.Equal("AMOUNT", FieldTypeCatalog.NumericRoleFor("AMOUNT"));
        Assert.Equal("PRICE", FieldTypeCatalog.NumericRoleFor("PRICE"));
        Assert.Equal("QTY", FieldTypeCatalog.NumericRoleFor("QTY"));
        Assert.Equal("RATE", FieldTypeCatalog.NumericRoleFor("RATE"));
        Assert.Equal("PERCENT", FieldTypeCatalog.NumericRoleFor("PERCENT"));
        Assert.Null(FieldTypeCatalog.NumericRoleFor("DECIMAL"));
        Assert.Null(FieldTypeCatalog.NumericRoleFor("INTEGER"));
        Assert.Null(FieldTypeCatalog.NumericRoleFor("TEXT"));
    }

    [Theory]
    [InlineData("TEXT", "nvarchar", true)]
    [InlineData("TEXT", "nchar", true)]
    [InlineData("LONG_TEXT", "ntext", true)]
    [InlineData("AMOUNT", "decimal", true)]
    [InlineData("QTY", "float", true)]
    [InlineData("INTEGER", "smallint", true)]
    [InlineData("DATETIME", "datetime", true)]
    [InlineData("BOOLEAN", "bit", true)]
    [InlineData("GUID", "uniqueidentifier", true)]
    [InlineData("AMOUNT", "nvarchar", false)]
    [InlineData("INTEGER", "date", false)]
    [InlineData("DATE", "datetime", false)]
    [InlineData("BOOLEAN", "nvarchar", false)]
    public void Affinity_MatchesPhysicalFamily(string abstractType, string physicalType, bool expected)
    {
        Assert.Equal(expected, FieldTypeCatalog.IsAffinityCompatible(abstractType, physicalType));
    }

    [Fact]
    public void FieldSettingMatrix_FollowsType()
    {
        Assert.True(FieldTypeCatalog.AllowsRegex("TEXT"));
        Assert.True(FieldTypeCatalog.AllowsRegex("INTEGER"));
        Assert.False(FieldTypeCatalog.AllowsRegex("AMOUNT"));
        Assert.False(FieldTypeCatalog.AllowsRegex("DATE"));
        Assert.True(FieldTypeCatalog.AllowsOptions("TEXT"));
        Assert.False(FieldTypeCatalog.AllowsOptions("DECIMAL"));
        Assert.True(FieldTypeCatalog.IsRangeType("AMOUNT"));
        Assert.True(FieldTypeCatalog.IsRangeType("DATE"));
        Assert.False(FieldTypeCatalog.IsRangeType("BOOLEAN"));
        Assert.False(FieldTypeCatalog.AllowsPlaceholder("BOOLEAN"));
        Assert.False(FieldTypeCatalog.AllowsPlaceholder("GUID"));
        Assert.True(FieldTypeCatalog.AllowsAutoIncrement("INTEGER"));
        Assert.False(FieldTypeCatalog.AllowsAutoIncrement("DECIMAL"));
    }

    [Fact]
    public void Resolve_LegacyDecimalWithRoleReturnsSemanticType()
    {
        Assert.Equal("AMOUNT", FieldTypeCatalog.Resolve("decimal", "AMOUNT"));
        Assert.Equal("AMOUNT", FieldTypeCatalog.Resolve("AMOUNT", null));
        Assert.Equal("TEXT", FieldTypeCatalog.Resolve("nvarchar", "AMOUNT"));
    }
}

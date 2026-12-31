using EOS.API.Data;
using EOS.API.Data.Metadata;
using Xunit;

namespace EOS.API.Tests;

public sealed class FieldOptionTests
{
    [Fact]
    public void Parse_LegacyKeyValueKeepsDisabledBang()
    {
        var options = FieldOptionParser.Parse("0=不管;1=可填;2=建议;3=必填+效期!");
        Assert.Equal(4, options.Count);
        Assert.Equal("3", options[3].Value);
        Assert.Equal("必填+效期", options[3].Label);
        Assert.True(options[3].Disabled);
        Assert.False(options[0].Disabled);
    }

    [Fact]
    public void Parse_PureValuesAndJsonMap()
    {
        var pure = FieldOptionParser.Parse("A, B ;C;;");
        Assert.Equal(["A", "B", "C"], pure.Select(option => option.Value));
        Assert.Equal(["A", "B", "C"], pure.Select(option => option.Label));

        var mapped = FieldOptionParser.Parse("{\"0\":\"周日\",\"1\":\"周一\"}");
        Assert.Equal(["0", "1"], mapped.Select(option => option.Value));
        Assert.Equal(["周日", "周一"], mapped.Select(option => option.Label));

        // 中文弯引号在整串不是合法 JSON 时纠正
        var repaired = FieldOptionParser.Parse("{“0”:“周日”}");
        Assert.Single(repaired);
        Assert.Equal("0", repaired[0].Value);
        Assert.Equal("周日", repaired[0].Label);
    }

    [Fact]
    public void Parse_JsonMapWithEmptyLabelFallsBackToKey()
    {
        var options = FieldOptionParser.Parse("{\"A\":\"\",\"B\":null}");
        Assert.Equal(["A", "B"], options.Select(option => option.Value));
        Assert.Equal(["A", "B"], options.Select(option => option.Label));
    }

    [Fact]
    public void Normalize_TrimsAndCompactsLegacyAndPureValues()
    {
        Assert.Equal("0=不管;1=可填;2=建议!", FieldOptionNormalizer.Normalize(" 0 = 不管 ; 1=可填;2= 建议! ").Value);
        Assert.Equal("A;B;C", FieldOptionNormalizer.Normalize("A, B;C").Value);
        Assert.Null(FieldOptionNormalizer.Normalize("   ").Value);
    }

    [Fact]
    public void Normalize_JsonMapCompactsAndEscapesNoneToChinese()
    {
        var result = FieldOptionNormalizer.Normalize("{ \"0\" : \"周日\", \"1\": \"周一\" }");
        Assert.Null(result.Error);
        Assert.Equal("{\"0\":\"周日\",\"1\":\"周一\"}", result.Value);
    }

    [Theory]
    [InlineData("[1,2]", "下拉选项的 KEY:VALUE 映射必须是 JSON 对象")]
    [InlineData("{bad", "下拉选项不是合法的 KEY:VALUE 映射")]
    [InlineData("A=1;A=2", "下拉选项的 KEY 重复：A。")]
    [InlineData("A=", "显示文本不能为空")]
    [InlineData("=1", "KEY 不能为空")]
    public void Normalize_RejectsInvalidShapes(string raw, string errorFragment)
    {
        var result = FieldOptionNormalizer.Normalize(raw);
        Assert.Null(result.Value);
        Assert.NotNull(result.Error);
        Assert.Contains(errorFragment, result.Error);
    }
}

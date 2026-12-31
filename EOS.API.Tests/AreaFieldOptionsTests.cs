using EOS.API.Data;
using EOS.API.Data.Metadata;
using Xunit;

namespace EOS.API.Tests;

public sealed class AreaFieldOptionsTests
{
    [Fact]
    public void Parse_AreaControlConfig_AndNotTreatedAsOptions()
    {
        const string raw = "{\"control\":\"area\",\"nameField\":\"REGION_NAME\",\"requireFull\":true,\"levels\":3}";
        Assert.True(AreaFieldOptions.TryParse(raw, out var options));
        Assert.Equal("REGION_NAME", options.NameField);
        Assert.Equal(3, options.MaxLevel);
        Assert.True(options.RequireFull);
        Assert.Empty(FieldOptionParser.Parse(raw));
        Assert.Equal(raw, FieldOptionNormalizer.Normalize(raw).Value);
        Assert.Null(FieldOptionNormalizer.Normalize(raw).Error);
    }

    [Fact]
    public void Parse_ClampsLevelsAndRejectsNonAreaMap()
    {
        Assert.True(AreaFieldOptions.TryParse("{\"control\":\"area\",\"levels\":9}", out var high));
        Assert.Equal(3, high.MaxLevel);
        Assert.True(AreaFieldOptions.TryParse("{\"control\":\"area\",\"levels\":0}", out var low));
        Assert.Equal(1, low.MaxLevel);
        Assert.False(AreaFieldOptions.TryParse("{\"0\":\"周日\"}", out _));
        Assert.False(AreaFieldOptions.TryParse("A=1;B=2", out _));
        Assert.False(AreaFieldOptions.TryParse(null, out _));
    }
}

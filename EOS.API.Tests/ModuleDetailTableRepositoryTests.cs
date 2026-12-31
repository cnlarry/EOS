using EOS.API.Data;
using EOS.API.Data.Metadata;
using Xunit;

namespace EOS.API.Tests;

public sealed class ModuleDetailTableRepositoryTests
{
    [Fact]
    public void ParseForeignKey_AcceptsCompositeKeyAndRejectsExpressions()
    {
        Assert.True(ModuleDetailTableRepository.TryParseForeignKey("BILL_TYPE;BILL_NO", out var columns, out _));
        Assert.Equal(["BILL_TYPE", "BILL_NO"], columns);
        Assert.Null(ModuleDetailTableRepository.ValidateForeignKey("PRO_NO;EDITION", ["PRO_NO", "EDITION"]));
        Assert.NotNull(ModuleDetailTableRepository.ValidateForeignKey("PRO_NO", ["PRO_NO", "EDITION"]));
        Assert.NotNull(ModuleDetailTableRepository.ValidateForeignKey("A=1;PRO_NO", ["PRO_NO", "EDITION"]));
        Assert.NotNull(ModuleDetailTableRepository.ValidateForeignKey("A;A", ["A", "B"]));
        Assert.False(ModuleDetailTableRepository.TryParseForeignKey("", out _, out _));
    }
}

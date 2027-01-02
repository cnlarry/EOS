using System.Text;
using EOS.API.Data.Assistant;
using EOS.API.Features.Assistant.ModelAccess;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 供应商密钥加密存取（ADR-050）：离线验证加解密往返、库内无明文、篡改/换密钥环/换口径
/// 一律判为"不可解密"而不是炸掉或静默当未配置。数据库用内存仓库替身，密钥环用临时提供程序。
/// </summary>
public sealed class AssistantSecretStoreTests
{
    private const int ProviderId = 7;
    private const string Secret = "sk-eos-secret-9f2a-7c1d";

    private static DataProtectedSecretStore NewStore(
        IAssistantSecretRepository repository, IDataProtectionProvider? protection = null) =>
        new(repository, protection ?? new EphemeralDataProtectionProvider(),
            NullLogger<DataProtectedSecretStore>.Instance);

    [Fact]
    public async Task Write_Then_Read_Roundtrips_And_Exposes_Only_Masked_Tail()
    {
        var repo = new InMemorySecretRepository();
        var store = NewStore(repo);

        await store.WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);

        var read = await store.ReadAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Configured, read.State);
        Assert.Equal(Secret, read.Value);

        var status = await store.GetStatusAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Configured, status.State);
        // 只露末四位：够确认配的是哪一个，不足以还原
        Assert.Equal("****7c1d", status.MaskedTail);

        var all = await store.ListStatusesAsync(CancellationToken.None);
        Assert.True(all.TryGetValue(ProviderId, out var listed));
        Assert.Equal(AssistantSecretState.Configured, listed.State);
        Assert.Equal("****7c1d", listed.MaskedTail);
    }

    [Fact]
    public async Task Ciphertext_Stored_In_Repository_Does_Not_Contain_Plaintext()
    {
        var repo = new InMemorySecretRepository();
        var store = NewStore(repo);

        await store.WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);

        var row = Assert.Single(await repo.ListAllAsync(CancellationToken.None));
        Assert.Equal(AssistantSecretProtector.Scheme, row.Scheme);
        Assert.NotEmpty(row.Ciphertext);
        Assert.False(ContainsSequence(row.Ciphertext, Encoding.UTF8.GetBytes(Secret)));
        Assert.NotEqual(Encoding.UTF8.GetBytes(Secret), row.Ciphertext);
    }

    [Fact]
    public async Task Overwrite_Replaces_The_Key()
    {
        var repo = new InMemorySecretRepository();
        var store = NewStore(repo);
        const string replacement = "sk-eos-rotated-0000-abcd";

        await store.WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);
        await store.WriteAsync(ProviderId, replacement, "admin2", CancellationToken.None);

        var read = await store.ReadAsync(ProviderId, CancellationToken.None);
        Assert.Equal(replacement, read.Value);
        Assert.Equal("****abcd", (await store.GetStatusAsync(ProviderId, CancellationToken.None)).MaskedTail);
        Assert.Equal("admin", repo.CreatedByOf(ProviderId));
        Assert.Equal("admin2", repo.ModifiedByOf(ProviderId));
    }

    [Fact]
    public async Task Missing_Row_Is_Missing_Not_Unreadable()
    {
        var store = NewStore(new InMemorySecretRepository());

        var read = await store.ReadAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Missing, read.State);
        Assert.Null(read.Value);

        var status = await store.GetStatusAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Missing, status.State);
        Assert.Null(status.MaskedTail);
        Assert.Empty(await store.ListStatusesAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Clear_Removes_The_Row_And_Returns_Whether_It_Existed()
    {
        var repo = new InMemorySecretRepository();
        var store = NewStore(repo);
        await store.WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);

        Assert.True(await store.ClearAsync(ProviderId, CancellationToken.None));
        Assert.False(await store.ClearAsync(ProviderId, CancellationToken.None));
        Assert.Equal(AssistantSecretState.Missing, (await store.ReadAsync(ProviderId, CancellationToken.None)).State);
    }

    [Fact]
    public async Task Tampered_Ciphertext_Is_Unreadable_Instead_Of_Throwing()
    {
        var repo = new InMemorySecretRepository();
        var store = NewStore(repo);
        await store.WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);

        // 改掉密文最后一个字节：AEAD 完整性校验必须拒绝
        var row = Assert.Single(await repo.ListAllAsync(CancellationToken.None));
        var tampered = row.Ciphertext.ToArray();
        tampered[^1] ^= 0x01;
        await repo.UpsertAsync(ProviderId, row.Scheme, tampered, "tamper", CancellationToken.None);

        var read = await store.ReadAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Unreadable, read.State);
        Assert.Null(read.Value);

        var status = await store.GetStatusAsync(ProviderId, CancellationToken.None);
        Assert.Equal(AssistantSecretState.Unreadable, status.State);
        Assert.Null(status.MaskedTail);
    }

    [Fact]
    public async Task Another_Key_Ring_Cannot_Decrypt_Existing_Ciphertext()
    {
        var repo = new InMemorySecretRepository();
        await NewStore(repo, new EphemeralDataProtectionProvider())
            .WriteAsync(ProviderId, Secret, "admin", CancellationToken.None);

        // 换了一份密钥环（或换机恢复库而未带密钥环）：必须如实报"不可解密"
        var other = NewStore(repo, new EphemeralDataProtectionProvider());
        Assert.Equal(AssistantSecretState.Unreadable, (await other.ReadAsync(ProviderId, CancellationToken.None)).State);
        Assert.Equal(AssistantSecretState.Unreadable,
            (await other.GetStatusAsync(ProviderId, CancellationToken.None)).State);
    }

    [Fact]
    public async Task Ciphertext_From_Another_Purpose_Is_Unreadable()
    {
        var repo = new InMemorySecretRepository();
        var protection = new EphemeralDataProtectionProvider();
        // 同一个密钥环、不同的 purpose：密文不可互换（purpose 参与派生，是隔离边界）
        var foreign = protection.CreateProtector(AssistantSecretProtector.Purpose + "-other")
            .Protect(Encoding.UTF8.GetBytes(Secret));
        await repo.UpsertAsync(ProviderId, AssistantSecretProtector.Scheme, foreign, "admin", CancellationToken.None);

        var store = NewStore(repo, protection);
        Assert.Equal(AssistantSecretState.Unreadable, (await store.ReadAsync(ProviderId, CancellationToken.None)).State);
    }

    [Fact]
    public async Task Unsupported_Scheme_Is_Unreadable()
    {
        var repo = new InMemorySecretRepository();
        await repo.UpsertAsync(ProviderId, "DP9", [1, 2, 3], "admin", CancellationToken.None);

        var store = NewStore(repo);
        Assert.Equal(AssistantSecretState.Unreadable, (await store.ReadAsync(ProviderId, CancellationToken.None)).State);
    }

    [Fact]
    public async Task Blank_Secret_Is_Rejected()
    {
        var store = NewStore(new InMemorySecretRepository());
        await Assert.ThrowsAsync<ArgumentException>(() =>
            store.WriteAsync(ProviderId, "   ", "admin", CancellationToken.None));
    }

    [Theory]
    [InlineData("abcd1234", "****1234")]
    [InlineData("abcd", "****")]
    [InlineData("ab", "**")]
    [InlineData("", null)]
    [InlineData(null, null)]
    public void Mask_Only_Reveals_Last_Four(string? value, string? expected)
    {
        Assert.Equal(expected, AssistantSecretProtector.MaskTail(value));
    }

    private static bool ContainsSequence(byte[] haystack, byte[] needle)
    {
        if (needle.Length == 0 || haystack.Length < needle.Length) return false;
        for (var i = 0; i <= haystack.Length - needle.Length; i++)
        {
            var match = true;
            for (var j = 0; j < needle.Length; j++)
            {
                if (haystack[i + j] != needle[j])
                {
                    match = false;
                    break;
                }
            }

            if (match) return true;
        }

        return false;
    }

    /// <summary>内存仓库替身：只记录密文行与审计列，供离线测试观察存取行为。</summary>
    private sealed class InMemorySecretRepository : IAssistantSecretRepository
    {
        private sealed class Row
        {
            public required AssistantSecretRow Secret { get; set; }
            public string CreatedBy { get; set; } = string.Empty;
            public string? ModifiedBy { get; set; }
        }

        private readonly Dictionary<int, Row> _rows = [];

        public string? CreatedByOf(int providerId) => _rows.TryGetValue(providerId, out var row) ? row.CreatedBy : null;

        public string? ModifiedByOf(int providerId) => _rows.TryGetValue(providerId, out var row) ? row.ModifiedBy : null;

        public Task<AssistantSecretRow?> GetAsync(int providerId, CancellationToken token) =>
            Task.FromResult(_rows.TryGetValue(providerId, out var row) ? row.Secret : null);

        public Task<IReadOnlyList<AssistantSecretRow>> ListAllAsync(CancellationToken token) =>
            Task.FromResult<IReadOnlyList<AssistantSecretRow>>(
                _rows.Values.Select(row => row.Secret).OrderBy(row => row.ProviderId).ToList());

        public Task UpsertAsync(int providerId, string scheme, byte[] ciphertext, string actor, CancellationToken token)
        {
            if (_rows.TryGetValue(providerId, out var existing))
            {
                existing.Secret = new AssistantSecretRow(providerId, scheme, ciphertext);
                existing.ModifiedBy = actor;
            }
            else
            {
                _rows[providerId] = new Row
                {
                    Secret = new AssistantSecretRow(providerId, scheme, ciphertext),
                    CreatedBy = actor,
                    ModifiedBy = actor,
                };
            }

            return Task.CompletedTask;
        }

        public Task<bool> DeleteAsync(int providerId, CancellationToken token) => Task.FromResult(_rows.Remove(providerId));
    }
}

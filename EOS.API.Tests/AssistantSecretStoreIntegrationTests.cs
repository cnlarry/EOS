using System.Text;
using EOS.API.Data;
using EOS.API.Data.Assistant;
using EOS.API.Features.Assistant.ModelAccess;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 密钥加密落库的真库集成测试（ADR-050 / 迁移 493）：
/// 写库后**库里只有密文**、读回明文一致；换一份密钥环后如实报不可解密；删供应商级联清掉密文。
/// </summary>
[Trait("Category", "Integration")]
public sealed class AssistantSecretStoreIntegrationTests : IDisposable
{
    private static readonly Lazy<string?> ConnectionString = new(
        () => Environment.GetEnvironmentVariable("MSSQL_ERP_CONN"));

    private readonly DbConnectionFactory _connections;
    private readonly AssistantModelCatalog _catalog;
    private readonly List<int> _providerIds = [];

    public AssistantSecretStoreIntegrationTests()
    {
        EnsureSchema();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:ErpDatabase"] = ConnectionString.Value,
            })
            .Build();
        _connections = new DbConnectionFactory(config);
        _catalog = new AssistantModelCatalog(_connections);
    }

    private static void EnsureSchema()
    {
        var connectionString = ConnectionString.Value;
        if (connectionString is null)
        {
            return;
        }

        var result = DbUp.DeployChanges.To
            .SqlDatabase(connectionString)
            .WithScriptsEmbeddedInAssembly(
                typeof(ErpDatabaseInitializer).Assembly,
                name => name.Contains(".Data.Migrations.", StringComparison.OrdinalIgnoreCase) &&
                        name.EndsWith(".sql", StringComparison.OrdinalIgnoreCase))
            .WithTransactionPerScript()
            .JournalToSqlTable("dbo", "ERP_SCHEMA_JOURNAL")
            .LogToConsole()
            .Build()
            .PerformUpgrade();
        if (!result.Successful)
        {
            throw new InvalidOperationException("测试前置：EOS.ERP 迁移失败", result.Error);
        }
    }

    private async Task<int> NewProviderAsync(CancellationToken token)
    {
        var providerId = await _catalog.CreateProviderAsync(new AssistantProviderWrite(
            Code: $"eossecret-{Guid.NewGuid():N}"[..16],
            DisplayName: "密钥集成测试供应商",
            BaseUrl: "https://api.integration.test/v1",
            ApiKeyRequired: true,
            TimeoutSeconds: 120,
            Enabled: true,
            SortIdx: 999,
            Remark: "集成测试创建"), "eosdev-test", token);
        _providerIds.Add(providerId);
        return providerId;
    }

    private DataProtectedSecretStore NewStore(IDataProtectionProvider protection) =>
        new(new AssistantSecretRepository(_connections), protection,
            NullLogger<DataProtectedSecretStore>.Instance);

    [Fact]
    public async Task Written_Secret_Roundtrips_While_Db_Stores_Only_Ciphertext()
    {
        if (ConnectionString.Value is null) return;
        var token = CancellationToken.None;
        var providerId = await NewProviderAsync(token);
        var store = NewStore(new EphemeralDataProtectionProvider());
        var secret = $"sk-eos-live-{Guid.NewGuid():N}";

        await store.WriteAsync(providerId, secret, "eosdev-test", token);

        var read = await store.ReadAsync(providerId, token);
        Assert.Equal(AssistantSecretState.Configured, read.State);
        Assert.Equal(secret, read.Value);
        var status = await store.GetStatusAsync(providerId, token);
        Assert.Equal(AssistantSecretState.Configured, status.State);
        Assert.Equal($"****{secret[^4..]}", status.MaskedTail);

        // 直接查库：只有密文与口径标识，明文子串不得出现
        using var conn = new SqlConnection(ConnectionString.Value);
        conn.Open();
        using var cmd = new SqlCommand(
            "SELECT SCHEME, CIPHERTEXT FROM dbo.ASSISTANT_PROVIDER_SECRET WHERE PROVIDER_ID = @Id;", conn);
        cmd.Parameters.AddWithValue("@Id", providerId);
        using var reader = cmd.ExecuteReader();
        Assert.True(await reader.ReadAsync());
        Assert.Equal(AssistantSecretProtector.Scheme, reader.GetString(0));
        var ciphertext = (byte[])reader["CIPHERTEXT"];
        var plaintext = Encoding.UTF8.GetBytes(secret);
        var containsPlaintext = false;
        for (var i = 0; i <= ciphertext.Length - plaintext.Length && !containsPlaintext; i++)
        {
            containsPlaintext = ciphertext.AsSpan(i, plaintext.Length).SequenceEqual(plaintext);
        }

        Assert.False(containsPlaintext);
    }

    [Fact]
    public async Task Different_Key_Ring_Reports_Unreadable_And_Deleting_Provider_Cascades_Secret()
    {
        if (ConnectionString.Value is null) return;
        var token = CancellationToken.None;
        var providerId = await NewProviderAsync(token);
        await NewStore(new EphemeralDataProtectionProvider())
            .WriteAsync(providerId, "sk-live-rotated-abcd", "eosdev-test", token);

        // 换一份密钥环（等价于密钥环丢失或换机恢复库）：不得抛异常，状态必须是不可解密
        var lostRing = NewStore(new EphemeralDataProtectionProvider());
        var read = await lostRing.ReadAsync(providerId, token);
        Assert.Equal(AssistantSecretState.Unreadable, read.State);
        Assert.Null(read.Value);
        Assert.Equal(AssistantSecretState.Unreadable, (await lostRing.GetStatusAsync(providerId, token)).State);

        // 删供应商：级联删除把密文行一并带走
        Assert.True(await _catalog.DeleteProviderAsync(providerId, token));
        _providerIds.Remove(providerId);

        using var conn = new SqlConnection(ConnectionString.Value);
        conn.Open();
        using var cmd = new SqlCommand(
            "SELECT COUNT(*) FROM dbo.ASSISTANT_PROVIDER_SECRET WHERE PROVIDER_ID = @Id;", conn);
        cmd.Parameters.AddWithValue("@Id", providerId);
        Assert.Equal(0, Convert.ToInt32(await cmd.ExecuteScalarAsync()));
    }

    public void Dispose()
    {
        var connectionString = ConnectionString.Value;
        if (connectionString is null) return;
        using var conn = new SqlConnection(connectionString);
        conn.Open();
        foreach (var id in _providerIds)
        {
            using var cmd = new SqlCommand(
                "DELETE FROM dbo.ASSISTANT_PROVIDER_SECRET WHERE PROVIDER_ID = @Id; "
                + "DELETE FROM dbo.ASSISTANT_PROVIDER WHERE PROVIDER_ID = @Id;", conn);
            cmd.Parameters.AddWithValue("@Id", id);
            cmd.ExecuteNonQuery();
        }
    }
}

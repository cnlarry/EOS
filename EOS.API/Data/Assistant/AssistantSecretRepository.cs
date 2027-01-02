using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Assistant;

/// <summary>
/// <c>dbo.ASSISTANT_PROVIDER_SECRET</c> 的一行：只有密文与加密口径，不含明文密钥（ADR-050）。
///
/// <para>
/// 这张表与 <see cref="AssistantProviderRow"/> 1:1（主键即 <c>PROVIDER_ID</c>）；没有行表示"未录入密钥"，
/// 不建行表示"不需要凭据"。只有密钥存取实现读写它，模型配置仓储不碰密文列。
/// </para>
/// </summary>
public sealed record AssistantSecretRow(int ProviderId, string Scheme, byte[] Ciphertext);

/// <summary>供应商密钥密文表的读写（只碰 <c>dbo.ASSISTANT_PROVIDER_SECRET</c>）。</summary>
public interface IAssistantSecretRepository
{
    Task<AssistantSecretRow?> GetAsync(int providerId, CancellationToken token);

    /// <summary>列出所有已存的密文行（管理面一次取全，避免按供应商逐条查库）。</summary>
    Task<IReadOnlyList<AssistantSecretRow>> ListAllAsync(CancellationToken token);

    /// <summary>写入或覆盖一把密钥的密文；<c>CREATED_BY</c> 只在首次插入时落值。</summary>
    Task UpsertAsync(int providerId, string scheme, byte[] ciphertext, string actor, CancellationToken token);

    /// <summary>清除密钥；返回是否删掉了行（本来就没有行返回 false）。</summary>
    Task<bool> DeleteAsync(int providerId, CancellationToken token);
}

/// <inheritdoc />
public sealed class AssistantSecretRepository(DbConnectionFactory connections) : IAssistantSecretRepository
{
    private const string Columns = "PROVIDER_ID, SCHEME, CIPHERTEXT";

    /// <inheritdoc />
    public async Task<AssistantSecretRow?> GetAsync(int providerId, CancellationToken token)
    {
        var sql = $"SELECT {Columns} FROM dbo.ASSISTANT_PROVIDER_SECRET WHERE PROVIDER_ID = @ProviderId;";
        await using var conn = connections.Create();
        await conn.OpenAsync(token);
        await using var cmd = new SqlCommand(sql, conn);
        cmd.Parameters.AddWithValue("@ProviderId", providerId);
        await using var reader = await cmd.ExecuteReaderAsync(token);
        return await reader.ReadAsync(token) ? Read(reader) : null;
    }

    /// <inheritdoc />
    public async Task<IReadOnlyList<AssistantSecretRow>> ListAllAsync(CancellationToken token)
    {
        var sql = $"SELECT {Columns} FROM dbo.ASSISTANT_PROVIDER_SECRET ORDER BY PROVIDER_ID;";
        var items = new List<AssistantSecretRow>();
        await using var conn = connections.Create();
        await conn.OpenAsync(token);
        await using var cmd = new SqlCommand(sql, conn);
        await using var reader = await cmd.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            items.Add(Read(reader));
        }

        return items;
    }

    /// <inheritdoc />
    public async Task UpsertAsync(
        int providerId, string scheme, byte[] ciphertext, string actor, CancellationToken token)
    {
        const string sql = """
            UPDATE dbo.ASSISTANT_PROVIDER_SECRET
            SET SCHEME = @Scheme, CIPHERTEXT = @Ciphertext, MODIFIED_BY = @Actor, MODIFIED_TIME = SYSUTCDATETIME()
            WHERE PROVIDER_ID = @ProviderId;
            IF @@ROWCOUNT = 0
                INSERT INTO dbo.ASSISTANT_PROVIDER_SECRET
                    (PROVIDER_ID, SCHEME, CIPHERTEXT, CREATED_BY, MODIFIED_BY)
                VALUES
                    (@ProviderId, @Scheme, @Ciphertext, @Actor, @Actor);
            """;
        await using var conn = connections.Create();
        await conn.OpenAsync(token);
        await using var cmd = new SqlCommand(sql, conn);
        cmd.Parameters.AddWithValue("@ProviderId", providerId);
        cmd.Parameters.AddWithValue("@Scheme", scheme);
        cmd.Parameters.AddWithValue("@Ciphertext", ciphertext);
        cmd.Parameters.AddWithValue("@Actor", actor);
        await cmd.ExecuteNonQueryAsync(token);
    }

    /// <inheritdoc />
    public async Task<bool> DeleteAsync(int providerId, CancellationToken token)
    {
        const string sql = "DELETE FROM dbo.ASSISTANT_PROVIDER_SECRET WHERE PROVIDER_ID = @ProviderId;";
        await using var conn = connections.Create();
        await conn.OpenAsync(token);
        await using var cmd = new SqlCommand(sql, conn);
        cmd.Parameters.AddWithValue("@ProviderId", providerId);
        return await cmd.ExecuteNonQueryAsync(token) > 0;
    }

    private static AssistantSecretRow Read(SqlDataReader reader) => new(
        reader.GetInt32(0),
        reader.GetString(1),
        (byte[])reader["CIPHERTEXT"]);
}

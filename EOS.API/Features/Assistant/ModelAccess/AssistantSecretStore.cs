using System.Security.Cryptography;
using System.Text;
using EOS.API.Data.Assistant;
using Microsoft.AspNetCore.DataProtection;

namespace EOS.API.Features.Assistant.ModelAccess;

/// <summary>供应商密钥的读取状态（ADR-050 §2.3）。</summary>
public enum AssistantSecretState
{
    /// <summary>没有密文行：尚未录入密钥。</summary>
    Missing = 0,

    /// <summary>密文存在且解密成功。</summary>
    Configured = 1,

    /// <summary>密文存在但解不开：密钥环缺失 / 被换、ApplicationName 变更或密文损坏。</summary>
    Unreadable = 2,
}

/// <summary>一次密钥读取的结果：状态 + 明文（仅 <see cref="AssistantSecretState.Configured"/> 有值）。</summary>
public sealed record AssistantSecretRead(AssistantSecretState State, string? Value)
{
    public static readonly AssistantSecretRead Missing = new(AssistantSecretState.Missing, null);

    public static readonly AssistantSecretRead Unreadable = new(AssistantSecretState.Unreadable, null);

    public static AssistantSecretRead Configured(string value) => new(AssistantSecretState.Configured, value);
}

/// <summary>管理面展示用的密钥状态：只有状态与掩码，永不含明文。</summary>
public sealed record AssistantSecretStatus(AssistantSecretState State, string? MaskedTail)
{
    public static readonly AssistantSecretStatus Missing = new(AssistantSecretState.Missing, null);

    public static readonly AssistantSecretStatus Unreadable = new(AssistantSecretState.Unreadable, null);
}

/// <summary>
/// 助手模型供应商密钥的存取（ADR-050：**加密后落库、读取时解密**）。
///
/// <para>
/// 密钥按供应商（<c>PROVIDER_ID</c>）存取，密文存在 <c>dbo.ASSISTANT_PROVIDER_SECRET</c>；
/// 明文只在服务端内存与对厂商的出站请求里出现——不写日志、不进审计、不下发前端、不进诊断包。
/// </para>
/// </summary>
public interface IAssistantSecretStore
{
    /// <summary>读取并解密某供应商的密钥（**只在服务端内部使用**，注入厂商请求头）。</summary>
    Task<AssistantSecretRead> ReadAsync(int providerId, CancellationToken token);

    /// <summary>界面展示用：状态 + 掩码末四位；解不开时如实给出 <see cref="AssistantSecretState.Unreadable"/>。</summary>
    Task<AssistantSecretStatus> GetStatusAsync(int providerId, CancellationToken token);

    /// <summary>一次取全（管理面供应商列表用）：只含已有密文行的供应商，缺键按 <see cref="AssistantSecretState.Missing"/> 处理。</summary>
    Task<IReadOnlyDictionary<int, AssistantSecretStatus>> ListStatusesAsync(CancellationToken token);

    /// <summary>加密并写入（覆盖）某供应商的密钥。</summary>
    Task WriteAsync(int providerId, string secret, string actor, CancellationToken token);

    /// <summary>清除某供应商的密钥；返回是否删掉了既有的密文行。</summary>
    Task<bool> ClearAsync(int providerId, CancellationToken token);
}

/// <summary>
/// 密钥加密原语：ASP.NET Core Data Protection（<see cref="IDataProtector"/>），purpose 固定为
/// <see cref="Purpose"/>（ADR-050 §2.1）。AEAD 自带完整性校验，密钥环由宿主统一持久化在库外。
/// </summary>
public sealed class AssistantSecretProtector
{
    /// <summary>当前加密口径标识，写入 <c>ASSISTANT_PROVIDER_SECRET.SCHEME</c>。</summary>
    public const string Scheme = "DP1";

    /// <summary>
    /// Data Protection 的 purpose。**稳定契约**：换掉它等于换一套密钥口径，既有密文全部解不开。
    /// </summary>
    public const string Purpose = "EOS.Assistant.ProviderSecret.v1";

    private readonly IDataProtector _protector;

    public AssistantSecretProtector(IDataProtectionProvider provider)
    {
        _protector = provider.CreateProtector(Purpose);
    }

    /// <summary>把明文密钥加密为可入库的字节。</summary>
    public byte[] Protect(string secret) => _protector.Protect(Encoding.UTF8.GetBytes(secret));

    /// <summary>解密；密文损坏、被篡改、purpose 不符或密钥环里找不到对应密钥时返回 false。</summary>
    public bool TryUnprotect(byte[] ciphertext, out string secret)
    {
        try
        {
            secret = Encoding.UTF8.GetString(_protector.Unprotect(ciphertext));
            return true;
        }
        catch (Exception ex) when (ex is CryptographicException or ArgumentException)
        {
            secret = string.Empty;
            return false;
        }
    }

    /// <summary>掩码：最多露末四位；太短就整体打码（界面上只够确认"配的是哪一个"，不足以还原）。</summary>
    internal static string? MaskTail(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return null;
        }

        return value.Length <= 4 ? new string('*', value.Length) : $"****{value[^4..]}";
    }
}

/// <summary>基于 <see cref="AssistantSecretProtector"/> 与 <c>dbo.ASSISTANT_PROVIDER_SECRET</c> 的默认实现。</summary>
public sealed class DataProtectedSecretStore(
    IAssistantSecretRepository repository,
    IDataProtectionProvider protectionProvider,
    ILogger<DataProtectedSecretStore> logger) : IAssistantSecretStore
{
    private readonly AssistantSecretProtector _protector = new(protectionProvider);

    /// <inheritdoc />
    public async Task<AssistantSecretRead> ReadAsync(int providerId, CancellationToken token)
    {
        var row = await repository.GetAsync(providerId, token);
        if (row is null)
        {
            return AssistantSecretRead.Missing;
        }

        return Unprotect(row) is { } secret
            ? AssistantSecretRead.Configured(secret)
            : AssistantSecretRead.Unreadable;
    }

    /// <inheritdoc />
    public async Task<AssistantSecretStatus> GetStatusAsync(int providerId, CancellationToken token)
    {
        var row = await repository.GetAsync(providerId, token);
        if (row is null)
        {
            return AssistantSecretStatus.Missing;
        }

        return Unprotect(row) is { } secret
            ? new AssistantSecretStatus(AssistantSecretState.Configured, AssistantSecretProtector.MaskTail(secret))
            : AssistantSecretStatus.Unreadable;
    }

    /// <inheritdoc />
    public async Task<IReadOnlyDictionary<int, AssistantSecretStatus>> ListStatusesAsync(CancellationToken token)
    {
        var rows = await repository.ListAllAsync(token);
        var statuses = new Dictionary<int, AssistantSecretStatus>();
        foreach (var row in rows)
        {
            statuses[row.ProviderId] = Unprotect(row) is { } secret
                ? new AssistantSecretStatus(AssistantSecretState.Configured, AssistantSecretProtector.MaskTail(secret))
                : AssistantSecretStatus.Unreadable;
        }

        return statuses;
    }

    /// <inheritdoc />
    public async Task WriteAsync(int providerId, string secret, string actor, CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(secret))
        {
            throw new ArgumentException("密钥不能为空。", nameof(secret));
        }

        await repository.UpsertAsync(
            providerId, AssistantSecretProtector.Scheme, _protector.Protect(secret), actor, token);
    }

    /// <inheritdoc />
    public Task<bool> ClearAsync(int providerId, CancellationToken token) =>
        repository.DeleteAsync(providerId, token);

    /// <summary>解不开时只记供应商主键与原因，绝不记密文或明文。</summary>
    private string? Unprotect(AssistantSecretRow row)
    {
        if (!string.Equals(row.Scheme, AssistantSecretProtector.Scheme, StringComparison.Ordinal))
        {
            logger.LogWarning(
                "供应商 {ProviderId} 的密钥加密口径 {Scheme} 不受支持，按不可解密处理。",
                row.ProviderId, row.Scheme);
            return null;
        }

        if (_protector.TryUnprotect(row.Ciphertext, out var secret))
        {
            return secret;
        }

        logger.LogWarning(
            "供应商 {ProviderId} 的密钥无法解密（密钥环缺失或已更换），按不可解密处理。",
            row.ProviderId);
        return null;
    }
}

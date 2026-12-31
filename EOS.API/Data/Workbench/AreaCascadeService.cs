using System.Data;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Workbench;

/// <summary>
/// 通用区划控件的保存期校验与名称回填：
/// 只接受 dbo.AREA 中存在的区划码；校验层级上限、父链完整与 requireFull（有下级必须继续选），
/// 并按 nameField 回填「省-市-区县」路径快照（不信任客户端提交的名称）。
/// 区划是全局字典，不参与 FIELD_RELATION 关联。
/// </summary>
internal static class AreaCascadeService
{
    internal sealed record Result(IReadOnlyList<FieldError> Errors, IReadOnlyList<(string Key, string Value)> Filled);

    internal sealed record AreaListItem(string AreaCode, string AreaName, string? ParentCode, int AreaLevel);

    private sealed record AreaRow(string AreaCode, string AreaName, int AreaLevel, string? ProvinceName, string? CityName);

    internal static async Task<IReadOnlyList<AreaListItem>> ListAsync(SqlConnection connection, CancellationToken token)
    {
        const string sql = """
            SELECT AREA_CODE, AREA_NAME, PARENT_CODE, CAST(AREA_LEVEL AS int)
            FROM dbo.AREA ORDER BY AREA_CODE;
            """;
        await using var command = new SqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(token);
        var rows = new List<AreaListItem>();
        while (await reader.ReadAsync(token))
        {
            rows.Add(new AreaListItem(
                reader.GetString(0).Trim(),
                reader.GetString(1).Trim(),
                reader.IsDBNull(2) ? null : reader.GetString(2).Trim(),
                reader.GetInt32(3)));
        }
        return rows;
    }

    public static async Task<Result> ApplyAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        IReadOnlyList<FormFieldDefinition> masterFields,
        IDictionary<string, object?> values,
        CancellationToken token)
    {
        var errors = new List<FieldError>();
        var filled = new List<(string Key, string Value)>();
        var keys = masterFields.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var field in masterFields)
        {
            if (field.IsVirtual || field.Area is not { } area) continue;
            var nameField = string.IsNullOrWhiteSpace(area.NameField) || field.Key.Equals(area.NameField, StringComparison.OrdinalIgnoreCase)
                ? null
                : area.NameField.Trim();
            if (nameField is not null && !keys.Contains(nameField)) nameField = null;
            var raw = values.TryGetValue(field.Key, out var value) ? Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture)?.Trim() : null;
            if (string.IsNullOrEmpty(raw))
            {
                if (nameField is not null)
                {
                    values[nameField] = string.Empty;
                    filled.Add((nameField, string.Empty));
                }
                continue;
            }

            var areaRow = await ReadAreaAsync(connection, transaction, raw, token);
            if (areaRow is null)
            {
                errors.Add(new FieldError(field.Key, $"「{field.Label}」不是有效的行政区划。", "INVALID_AREA"));
                continue;
            }
            if (areaRow.AreaLevel > area.MaxLevel)
            {
                errors.Add(new FieldError(field.Key, $"「{field.Label}」的行政区划层级不正确。", "INVALID_AREA"));
                continue;
            }
            if (area.RequireFull && areaRow.AreaLevel < 3 && await HasChildAsync(connection, transaction, areaRow.AreaCode, areaRow.AreaLevel + 1, token))
            {
                errors.Add(new FieldError(field.Key, $"「{field.Label}」还有下级区划，请继续选择。", "AREA_INCOMPLETE"));
                continue;
            }
            if (areaRow.AreaLevel == 3 && (string.IsNullOrWhiteSpace(areaRow.ProvinceName) || string.IsNullOrWhiteSpace(areaRow.CityName)))
            {
                errors.Add(new FieldError(field.Key, $"「{field.Label}」的行政区划层级不正确。", "INVALID_AREA"));
                continue;
            }
            if (nameField is not null)
            {
                var path = string.Join("-", new[] { areaRow.ProvinceName, areaRow.CityName, areaRow.AreaName }
                    .Where(part => !string.IsNullOrWhiteSpace(part)).Select(part => part!.Trim()));
                values[nameField] = path;
                filled.Add((nameField, path));
            }
        }
        return new Result(errors, filled);
    }

    private static async Task<AreaRow?> ReadAreaAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        string code,
        CancellationToken token)
    {
        const string sql = """
            SELECT a.AREA_CODE, a.AREA_NAME, CAST(a.AREA_LEVEL AS int),
                   p.AREA_NAME AS PROVINCE_NAME, c.AREA_NAME AS CITY_NAME
            FROM dbo.AREA a
            LEFT JOIN dbo.AREA c ON c.AREA_CODE = CASE WHEN a.AREA_LEVEL = 3 THEN a.PARENT_CODE ELSE NULL END
            LEFT JOIN dbo.AREA p ON p.AREA_CODE = CASE WHEN a.AREA_LEVEL = 3 THEN c.PARENT_CODE
                                                       WHEN a.AREA_LEVEL = 2 THEN a.PARENT_CODE ELSE NULL END
            WHERE a.AREA_CODE = @Code;
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@Code", SqlDbType.Char, 6).Value = code;
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return null;
        return new AreaRow(
            reader.GetString(0).Trim(),
            reader.GetString(1).Trim(),
            reader.GetInt32(2),
            reader.IsDBNull(3) ? null : reader.GetString(3).Trim(),
            reader.IsDBNull(4) ? null : reader.GetString(4).Trim());
    }

    private static async Task<bool> HasChildAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        string code,
        int nextLevel,
        CancellationToken token)
    {
        const string sql = "SELECT CASE WHEN EXISTS (SELECT 1 FROM dbo.AREA WHERE PARENT_CODE=@Code AND AREA_LEVEL=@NextLevel) THEN 1 ELSE 0 END;";
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@Code", SqlDbType.Char, 6).Value = code;
        command.Parameters.Add("@NextLevel", SqlDbType.TinyInt).Value = (byte)nextLevel;
        return Convert.ToInt32(await command.ExecuteScalarAsync(token)) == 1;
    }
}

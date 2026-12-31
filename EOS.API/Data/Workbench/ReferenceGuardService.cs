using System.Data;
using System.Globalization;
using System.Text.Json;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Workbench;

/// <summary>
/// 引用存在性守卫：ONLY_CHOOSE 字段提交非空值时，值必须存在于其选择器来源表的目标列里。
/// 目标表/列只从字段的选择器来源（RETURN_ITEMS 中 target=字段键 → source column；缺省回落目标表单列主键）解析，
/// 不接受客户端提交。标识符经白名单正则与 sys.columns 校验；无法解析目标的字段不拦截（不因脏元数据卡死保存）。
/// 按（目标表, 目标列）分组、500 分片查询；主表与明细共用同一套判定与文案。
/// </summary>
internal static class ReferenceGuardService
{
    internal const string Code = "REFERENCE_NOT_FOUND";
    internal const string Message = "只能选择已存在的数据。";
    internal const string ApprovedMessage = "只能引用已审核的数据。";

    private sealed record Check(string FieldKey, string Value, int? RowIndex);
    private sealed record Target(string Table, string Column, bool RequireApproved);

    public static Task<IReadOnlyList<FieldError>> ValidateAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyDictionary<string, object?> values,
        CancellationToken token,
        string? sourceTable = null,
        int? rowIndex = null)
    {
        var checks = new List<Check>();
        foreach (var field in fields)
        {
            if (!field.OnlyChoose) continue;
            if (!values.TryGetValue(field.Key, out var raw) || raw is null) continue;
            var text = Convert.ToString(raw, CultureInfo.InvariantCulture)?.Trim();
            if (string.IsNullOrEmpty(text)) continue;
            checks.Add(new Check(field.Key, text, rowIndex));
        }
        return RunAsync(connection, transaction, fields, checks, token, sourceTable);
    }

    public static Task<IReadOnlyList<FieldError>> ValidateRowsAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyList<IReadOnlyDictionary<string, object?>> rows,
        CancellationToken token,
        string? sourceTable = null)
    {
        var onlyChoose = fields.Where(field => field.OnlyChoose).ToList();
        if (onlyChoose.Count == 0 || rows.Count == 0)
            return Task.FromResult<IReadOnlyList<FieldError>>([]);
        var checks = new List<Check>();
        for (var index = 0; index < rows.Count; index++)
        {
            foreach (var field in onlyChoose)
            {
                if (!rows[index].TryGetValue(field.Key, out var raw) || raw is null) continue;
                var text = Convert.ToString(raw, CultureInfo.InvariantCulture)?.Trim();
                if (string.IsNullOrEmpty(text)) continue;
                checks.Add(new Check(field.Key, text, index));
            }
        }
        return RunAsync(connection, transaction, onlyChoose, checks, token, sourceTable);
    }

    private static async Task<IReadOnlyList<FieldError>> RunAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        IReadOnlyList<FormFieldDefinition> fields,
        List<Check> checks,
        CancellationToken token,
        string? sourceTable = null)
    {
        var errors = new List<FieldError>();
        if (checks.Count == 0) return errors;
        var fieldByKey = fields.ToDictionary(field => field.Key, StringComparer.OrdinalIgnoreCase);
        var targetsCache = new Dictionary<string, IReadOnlyList<Target>>(StringComparer.OrdinalIgnoreCase);
        foreach (var fieldGroup in checks.GroupBy(check => check.FieldKey, StringComparer.OrdinalIgnoreCase))
        {
            if (!targetsCache.TryGetValue(fieldGroup.Key, out var targets))
            {
                var field = fieldByKey.GetValueOrDefault(fieldGroup.Key);
                targets = field is null ? [] : await ResolveTargetsAsync(connection, transaction, field, token);
                // 主键字段指向自身表的选择器描述的是记录身份（如主档编号自选择），不是外键引用：
                // 新建记录尚不存在批核行、编辑未批核记录更不该被"只能引用已审核的数据"拦住。
                if (field is { IsPrimaryKey: true } && !string.IsNullOrWhiteSpace(sourceTable))
                {
                    targets = targets
                        .Where(target => !string.Equals(target.Table, sourceTable, StringComparison.OrdinalIgnoreCase))
                        .ToList();
                }
                targetsCache[fieldGroup.Key] = targets;
            }
            if (targets.Count == 0) continue;
            var distinctValues = fieldGroup.Select(check => check.Value).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var target in targets)
            {
                existing.UnionWith(await QueryExistingAsync(connection, transaction, target, distinctValues, token));
            }
            var requireApproved = targets.All(target => target.RequireApproved);
            foreach (var check in fieldGroup)
            {
                if (existing.Contains(check.Value)) continue;
                errors.Add(new FieldError(check.FieldKey, requireApproved ? ApprovedMessage : Message, Code, check.RowIndex));
            }
        }
        return errors;
    }

    private static async Task<IReadOnlyList<Target>> ResolveTargetsAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        FormFieldDefinition field,
        CancellationToken token)
    {
        var targets = new List<Target>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var source in field.Choosers.Where(candidate =>
                     candidate.Active && !string.IsNullOrWhiteSpace(candidate.Table) && WorkbenchSql.Identifier.IsMatch(candidate.Table.Trim())))
        {
            var table = source.Table!.Trim();
            string? column = null;
            if (!string.IsNullOrWhiteSpace(source.ReturnMapping))
            {
                try
                {
                    using var document = JsonDocument.Parse(source.ReturnMapping);
                    if (document.RootElement.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var item in document.RootElement.EnumerateArray())
                        {
                            if (item.ValueKind != JsonValueKind.Object) continue;
                            var target = item.TryGetProperty("target", out var targetValue) ? targetValue.GetString()?.Trim() : null;
                            var sourceColumn = item.TryGetProperty("column", out var columnValue) ? columnValue.GetString()?.Trim() : null;
                            if (target is null || sourceColumn is null) continue;
                            if (target.Equals(field.Key, StringComparison.OrdinalIgnoreCase)
                                && WorkbenchSql.Identifier.IsMatch(sourceColumn))
                            {
                                column = sourceColumn;
                                break;
                            }
                        }
                    }
                }
                catch (JsonException)
                {
                    // 回填映射损坏时不拦保存（与 chooser 配置错误同一容错口径）
                }
            }
            if (column is null)
            {
                var pkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, table, token);
                if (pkColumns.Count == 1) column = pkColumns[0];
            }
            if (column is null) continue;
            if (!await ColumnExistsAsync(connection, transaction, table, column, token)) continue;
            // 与选择器同口径：目标表带 APPROVED 列时只允许引用已批核数据
            var requireApproved = await ColumnExistsAsync(connection, transaction, table, "APPROVED", token);
            if (seen.Add(table + "\u001f" + column)) targets.Add(new Target(table, column, requireApproved));
        }
        return targets;
    }

    private static async Task<bool> ColumnExistsAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        string table,
        string column,
        CancellationToken token)
    {
        const string existsSql = """
            SELECT 1
            FROM sys.columns c
            JOIN sys.objects o ON c.object_id=o.object_id AND o.type IN ('U','V')
            JOIN sys.schemas s ON o.schema_id=s.schema_id
            WHERE s.name=N'dbo' AND o.name=@Table AND c.name=@Column;
            """;
        await using var command = new SqlCommand(existsSql, connection, transaction);
        command.Parameters.Add("@Table", SqlDbType.NVarChar, 128).Value = table;
        command.Parameters.Add("@Column", SqlDbType.NVarChar, 128).Value = column;
        return await command.ExecuteScalarAsync(token) is not null;
    }

    private static async Task<HashSet<string>> QueryExistingAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        Target target,
        IReadOnlyList<string> values,
        CancellationToken token)
    {
        var existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        const int chunkSize = 500;
        for (var offset = 0; offset < values.Count; offset += chunkSize)
        {
            var chunk = values.Skip(offset).Take(chunkSize).ToList();
            await using var command = new SqlCommand { Connection = connection, Transaction = transaction };
            var parameterNames = new List<string>(chunk.Count);
            for (var index = 0; index < chunk.Count; index++)
            {
                var name = "@v" + index.ToString(CultureInfo.InvariantCulture);
                parameterNames.Add(name);
                command.Parameters.Add(name, SqlDbType.NVarChar, 4000).Value = chunk[index];
            }
            var approvedFilter = target.RequireApproved ? " AND ISNULL([APPROVED],0)=1" : string.Empty;
            command.CommandText = $"SELECT DISTINCT CONVERT(NVARCHAR(4000), [{target.Column}]) FROM dbo.[{target.Table}] WHERE [{target.Column}] IN ({string.Join(',', parameterNames)}){approvedFilter};";
            await using var reader = await command.ExecuteReaderAsync(token);
            while (await reader.ReadAsync(token))
            {
                if (reader.IsDBNull(0)) continue;
                var value = reader.GetString(0).Trim();
                if (value.Length > 0) existing.Add(value);
            }
        }
        return existing;
    }
}

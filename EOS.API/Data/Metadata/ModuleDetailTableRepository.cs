using System.Data;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Metadata;

/// <summary>
/// MODULE_DETAIL_TABLES 读取与主键关联列校验（多明细表模型 P2）。
/// FOREIGN_KEY 存明细侧关联列名，按主表主键顺序以 ';' 分隔（适配 EOS 复合主键）。
/// </summary>
public static class ModuleDetailTableRepository
{
    public static async Task<IReadOnlyList<ModuleDetailTableDefinition>> ReadAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        int moduleId,
        CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(d.T_ID)), d.SORT_NO, LTRIM(RTRIM(ISNULL(d.TITLE,''))),
                   LTRIM(RTRIM(d.FOREIGN_KEY)), d.DETAIL_NO_FIELDS, d.DETAIL_NO_SAVE, d.NOT_BACK_FIELDS,
                   d.DETAIL_IMPORT_ENABLED,
                   COALESCE(NULLIF(LTRIM(RTRIM(t.T_DESC)),''), LTRIM(RTRIM(d.T_ID)))
            FROM dbo.MODULE_DETAIL_TABLES d
            LEFT JOIN dbo.TABLES t ON LTRIM(RTRIM(t.T_ID)) = LTRIM(RTRIM(d.T_ID))
            WHERE d.M_IDX = @ModuleId
            ORDER BY d.SORT_NO, d.T_ID;
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var rows = new List<ModuleDetailTableDefinition>();
        while (await reader.ReadAsync(token))
        {
            var normalized = TryParseForeignKey(reader.IsDBNull(3) ? null : reader.GetString(3), out var columns, out _);
            rows.Add(new ModuleDetailTableDefinition(
                moduleId,
                reader.GetString(0),
                reader.GetInt32(1),
                string.IsNullOrWhiteSpace(reader.GetString(2)) ? null : reader.GetString(2),
                reader.IsDBNull(3) ? string.Empty : reader.GetString(3),
                normalized ? columns : [],
                reader.IsDBNull(4) ? null : reader.GetString(4),
                !reader.IsDBNull(5) && reader.GetBoolean(5),
                reader.IsDBNull(6) ? null : reader.GetString(6),
                !reader.IsDBNull(7) && reader.GetBoolean(7),
                reader.GetString(8)));
        }
        return rows;
    }

    /// <summary>解析 FOREIGN_KEY 列清单：必须是分号分隔的合法标识符（单主键即单列）。</summary>
    public static bool TryParseForeignKey(string? raw, out IReadOnlyList<string> columns, out string? error)
    {
        columns = [];
        error = null;
        if (string.IsNullOrWhiteSpace(raw))
        {
            error = "FOREIGN_KEY 不能为空。";
            return false;
        }
        var parts = raw.Split(';', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) { error = "FOREIGN_KEY 不能为空。"; return false; }
        foreach (var part in parts)
        {
            if (!WorkbenchSql.Identifier.IsMatch(part))
            {
                error = $"FOREIGN_KEY 列名非法：{part}。";
                return false;
            }
        }
        columns = parts.Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (columns.Count != parts.Length)
        {
            error = "FOREIGN_KEY 存在重复列。";
            return false;
        }
        return true;
    }

    public static string? ValidateForeignKey(string? raw, IReadOnlyList<string> masterPkColumns)
    {
        if (!TryParseForeignKey(raw, out var columns, out var error)) return error;
        if (masterPkColumns.Count == 0) return "主表没有主键，无法建立明细关联。";
        if (columns.Count != masterPkColumns.Count)
            return $"FOREIGN_KEY 列数（{columns.Count}）必须等于主表主键列数（{masterPkColumns.Count}）。";
        return null;
    }
    /// <summary>主表主键列（按 key_ordinal 顺序），供 FOREIGN_KEY 生成与校验。</summary>
    public static async Task<IReadOnlyList<string>> ReadMasterPrimaryKeyAsync(
        SqlConnection connection, SqlTransaction? transaction, string masterTable, CancellationToken token)
    {
        const string sql = """
            SELECT c.name
            FROM sys.indexes i
            JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id
            JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id
            WHERE i.object_id=OBJECT_ID(N'dbo.'+@MasterTable) AND i.is_primary_key=1
            ORDER BY ic.key_ordinal;
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@MasterTable", SqlDbType.NVarChar, 128).Value = masterTable;
        var columns = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token)) columns.Add(reader.GetString(0).Trim());
        return columns;
    }

    /// <summary>
    /// 保存一个模块的明细表清单（全量替换语义，同一事务内）：校验表标识符/重复/标题长度/FOREIGN_KEY 与主表主键列数一致，
    /// 校验关联列在明细表中真实存在，SORT_NO 归一为 10、20…；返回保存后的清单。
    /// </summary>
    public static async Task<IReadOnlyList<ModuleDetailTableDefinition>> SaveAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        int moduleId,
        string masterTable,
        IReadOnlyList<ModuleDetailTableDefinition> items,
        string updatedBy,
        CancellationToken token)
    {
        if (!WorkbenchSql.Identifier.IsMatch(masterTable))
            throw new ArgumentException("操作主表名无效。");
        var masterPk = await ReadMasterPrimaryKeyAsync(connection, transaction, masterTable, token);
        if (masterPk.Count == 0)
            throw new ArgumentException($"操作主表 {masterTable} 没有主键，无法建立明细关联。");
        var seenTables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var normalized = new List<ModuleDetailTableDefinition>();
        var sort = 10;
        foreach (var item in items)
        {
            var table = item.TableId?.Trim() ?? string.Empty;
            if (!WorkbenchSql.Identifier.IsMatch(table))
                throw new ArgumentException($"操作副表名无效：{item.TableId}");
            if (!seenTables.Add(table))
                throw new ArgumentException($"操作副表重复：{table}。");
            var title = string.IsNullOrWhiteSpace(item.Title) ? null : item.Title.Trim();
            if (title is { Length: > 100 })
                throw new ArgumentException($"明细表页签标题过长：{table}（最多 100 字）。");
            var fk = item.ForeignKey?.Trim() ?? string.Empty;
            if (ValidateForeignKey(fk, masterPk) is { } fkError)
                throw new ArgumentException(fkError);
            if (!TryParseForeignKey(fk, out var fkColumns, out _))
                throw new ArgumentException($"FOREIGN_KEY 无效：{table}。");
            foreach (var column in fkColumns)
            {
                await using var exists = new SqlCommand(
                    "SELECT COUNT(*) FROM sys.columns WHERE object_id=OBJECT_ID(N'dbo.'+@Table) AND name=@Column;",
                    connection, transaction);
                exists.Parameters.Add("@Table", SqlDbType.NVarChar, 128).Value = table;
                exists.Parameters.Add("@Column", SqlDbType.NVarChar, 128).Value = column;
                if (Convert.ToInt32(await exists.ExecuteScalarAsync(token) ?? 0) == 0)
                    throw new ArgumentException($"操作副表 {table} 缺少关联列 {column}，无法建立明细关联。");
            }
            normalized.Add(item with
            {
                ModuleId = moduleId,
                TableId = table,
                SortNo = sort,
                Title = title,
                ForeignKey = string.Join(';', fkColumns),
                ForeignKeyColumns = fkColumns,
                DisplayTitle = title ?? item.DisplayTitle,
            });
            sort += 10;
        }
        await using (var clear = new SqlCommand("DELETE FROM dbo.MODULE_DETAIL_TABLES WHERE M_IDX=@ModuleId;", connection, transaction))
        {
            clear.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
            await clear.ExecuteNonQueryAsync(token);
        }
        const string insertSql = """
            INSERT INTO dbo.MODULE_DETAIL_TABLES
                (M_IDX, T_ID, SORT_NO, TITLE, FOREIGN_KEY, DETAIL_NO_FIELDS, DETAIL_NO_SAVE, NOT_BACK_FIELDS,
                 DETAIL_IMPORT_ENABLED, MODIFIED_BY, MODIFIED_TIME)
            VALUES
                (@ModuleId, @Table, @SortNo, @Title, @ForeignKey, @NoFields, @NoSave, @NotBack,
                 @ImportEnabled, @UpdatedBy, SYSDATETIME());
            """;
        foreach (var row in normalized)
        {
            await using var insert = new SqlCommand(insertSql, connection, transaction);
            insert.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
            insert.Parameters.Add("@Table", SqlDbType.NVarChar, 100).Value = row.TableId;
            insert.Parameters.Add("@SortNo", SqlDbType.Int).Value = row.SortNo;
            insert.Parameters.Add("@Title", SqlDbType.NVarChar, 100).Value = (object?)row.Title ?? DBNull.Value;
            insert.Parameters.Add("@ForeignKey", SqlDbType.NVarChar, 500).Value = row.ForeignKey;
            insert.Parameters.Add("@NoFields", SqlDbType.NVarChar, 1000).Value = (object?)row.DetailNoFields ?? DBNull.Value;
            insert.Parameters.Add("@NoSave", SqlDbType.Bit).Value = row.DetailNoSave;
            insert.Parameters.Add("@NotBack", SqlDbType.NVarChar, 1000).Value = (object?)row.NotBackFields ?? DBNull.Value;
            insert.Parameters.Add("@ImportEnabled", SqlDbType.Bit).Value = row.DetailImportEnabled;
            insert.Parameters.Add("@UpdatedBy", SqlDbType.NVarChar, 50).Value = updatedBy;
            await insert.ExecuteNonQueryAsync(token);
        }
        return normalized;
    }

}

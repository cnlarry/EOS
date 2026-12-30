using System.Data;
using EOS.API.Data.Reports;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data;

/// <summary>
/// 报表定义维护：
/// REPORT 主子表 + REPORT_SORT 方案，固定列白名单、标识符/字段串校验、值参数化。
/// 字段选择器选项来自 MODULES + FIELDS 元数据（物理列存在校验）。
/// </summary>
public sealed class ReportAdminRepository(DbConnectionFactory connections)
{
    public async Task<List<ReportAdminModuleOption>> ListModulesAsync(CancellationToken token)
    {
        const string sql = """
            SELECT DISTINCT m.M_IDX,LTRIM(RTRIM(ISNULL(m.M_DESC,'')))
            FROM dbo.MODULES m WITH (NOLOCK)
            WHERE ISNULL(m.M_TAG,1)=1
              AND (LTRIM(RTRIM(ISNULL(m.M_URL,''))) LIKE 'RPT/%'
                   OR LTRIM(RTRIM(ISNULL(m.M_URL,''))) LIKE '~/RPT/%'
                   OR EXISTS (SELECT 1 FROM dbo.REPORT r WITH (NOLOCK) WHERE r.M_IDX=m.M_IDX))
            ORDER BY m.M_IDX;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminModuleOption>();
        while (await reader.ReadAsync(token))
            result.Add(new ReportAdminModuleOption(reader.GetInt32(0), reader.GetString(1)));
        return result;
    }

    public async Task<List<ReportAdminDraft>> ListReportsAsync(int moduleId, CancellationToken token)
    {
        // 列序必须与 ReportAdminDraft 的形参顺序一致（FormatId 是末位可选参数）：
        // 错位会让 GetBoolean 读到文本列，直接抛 InvalidCastException。
        const string sql = """
            SELECT LTRIM(RTRIM(REPORT_ID)),LTRIM(RTRIM(ISNULL(REPORT_NAME,''))),M_IDX,
                   LTRIM(RTRIM(ISNULL(ISO_NO,''))),LTRIM(RTRIM(ISNULL(HEADER_ID,''))),LTRIM(RTRIM(ISNULL(TAIL_ID,''))),
                   LTRIM(RTRIM(ISNULL(FOOTER_TEXT,''))),ISNULL(IS_DEFAULT,0),
                   LTRIM(RTRIM(ISNULL(REPORT_FILTER,''))),LTRIM(RTRIM(ISNULL(REMARK,''))),
                   LTRIM(RTRIM(ISNULL(FORMAT_ID,''))),LTRIM(RTRIM(ISNULL(COMPANY_ID,''))),
                   LTRIM(RTRIM(ISNULL(DETAIL_TABLE,'')))
            FROM dbo.REPORT WITH (NOLOCK) WHERE M_IDX=@ModuleId ORDER BY IS_DEFAULT DESC,REPORT_ID;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminDraft>();
        while (await reader.ReadAsync(token))
        {
            result.Add(new ReportAdminDraft(
                reader.GetString(0).Trim(), EmptyToNull(reader.GetString(1)), reader.GetInt32(2),
                EmptyToNull(reader.GetString(3)), EmptyToNull(reader.GetString(4)), EmptyToNull(reader.GetString(5)),
                EmptyToNull(reader.GetString(6)), reader.GetBoolean(7),
                EmptyToNull(reader.GetString(8)), EmptyToNull(reader.GetString(9)), EmptyToNull(reader.GetString(10)),
                EmptyToNull(reader.GetString(11)), DetailTable: EmptyToNull(reader.GetString(12))));
        }
        return result;
    }

    /// <summary>全部报表定义（不分模块）：2201 定制页以单一列表呈现全部模块报表。</summary>
    public async Task<List<ReportAdminDraft>> ListAllReportsAsync(CancellationToken token)
    {
        // 列序同 ListReportsAsync：与 ReportAdminDraft 的形参顺序一一对应。
        const string sql = """
            SELECT LTRIM(RTRIM(REPORT_ID)),LTRIM(RTRIM(ISNULL(REPORT_NAME,''))),M_IDX,
                   LTRIM(RTRIM(ISNULL(ISO_NO,''))),LTRIM(RTRIM(ISNULL(HEADER_ID,''))),LTRIM(RTRIM(ISNULL(TAIL_ID,''))),
                   LTRIM(RTRIM(ISNULL(FOOTER_TEXT,''))),ISNULL(IS_DEFAULT,0),
                   LTRIM(RTRIM(ISNULL(REPORT_FILTER,''))),LTRIM(RTRIM(ISNULL(REMARK,''))),
                   LTRIM(RTRIM(ISNULL(FORMAT_ID,''))),LTRIM(RTRIM(ISNULL(COMPANY_ID,''))),
                   LTRIM(RTRIM(ISNULL(DETAIL_TABLE,'')))
            FROM dbo.REPORT WITH (NOLOCK) ORDER BY M_IDX,IS_DEFAULT DESC,REPORT_ID;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminDraft>();
        while (await reader.ReadAsync(token))
        {
            result.Add(new ReportAdminDraft(
                reader.GetString(0).Trim(), EmptyToNull(reader.GetString(1)), reader.GetInt32(2),
                EmptyToNull(reader.GetString(3)), EmptyToNull(reader.GetString(4)), EmptyToNull(reader.GetString(5)),
                EmptyToNull(reader.GetString(6)), reader.GetBoolean(7),
                EmptyToNull(reader.GetString(8)), EmptyToNull(reader.GetString(9)), EmptyToNull(reader.GetString(10)),
                EmptyToNull(reader.GetString(11)), DetailTable: EmptyToNull(reader.GetString(12))));
        }
        return result;
    }

    public async Task CreateReportAsync(ReportAdminDraft draft, string user, CancellationToken token)
    {
        await EnsureDetailTableBelongsToModuleAsync(draft.DetailTable, draft.ModuleId, token);
        const string sql = """
            INSERT INTO dbo.REPORT
                (REPORT_ID,REPORT_NAME,M_IDX,ISO_NO,HEADER_ID,FOOTER_TEXT,TAIL_ID,FORMAT_ID,COMPANY_ID,
                 IS_DEFAULT,REMARK,REPORT_FILTER,DETAIL_TABLE,CREATED_BY,CREATED_TIME,MODIFIED_BY,MODIFIED_TIME)
            VALUES
                (@ReportId,@ReportName,@ModuleId,@IsoNo,@HeaderId,@FooterText,@TailId,@FormatId,@CompanyId,
                 @IsDefault,@Remark,@ReportFilter,@DetailTable,@User,GETDATE(),@User,GETDATE());
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        AddReportParameters(command, draft, user);
        await command.ExecuteNonQueryAsync(token);
    }

    public async Task<bool> UpdateReportAsync(string reportId, ReportAdminDraft draft, string user, CancellationToken token)
    {
        if (!string.IsNullOrWhiteSpace(draft.DetailTable))
        {
            int? moduleId = draft.ModuleId;
            if (moduleId is null or <= 0)
            {
                await using var lookup = connections.Create();
                await lookup.OpenAsync(token);
                await using var lookupCmd = new SqlCommand("SELECT TOP 1 M_IDX FROM dbo.REPORT WHERE LTRIM(RTRIM(REPORT_ID))=@ReportId;", lookup);
                lookupCmd.Parameters.Add("@ReportId", SqlDbType.NVarChar, 100).Value = reportId.Trim();
                var value = await lookupCmd.ExecuteScalarAsync(token);
                moduleId = value is null or DBNull ? null : Convert.ToInt32(value);
            }
            await EnsureDetailTableBelongsToModuleAsync(draft.DetailTable, moduleId, token);
        }
        const string sql = """
            UPDATE dbo.REPORT
            SET REPORT_NAME=@ReportName,ISO_NO=@IsoNo,HEADER_ID=@HeaderId,FOOTER_TEXT=@FooterText,TAIL_ID=@TailId,
                FORMAT_ID=@FormatId,COMPANY_ID=@CompanyId,DETAIL_TABLE=@DetailTable,
                IS_DEFAULT=@IsDefault,REMARK=@Remark,REPORT_FILTER=@ReportFilter,
                MODIFIED_BY=@User,MODIFIED_TIME=GETDATE()
            WHERE REPORT_ID=@ReportId;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = reportId.Trim();
        AddReportParameters(command, draft, user, includeModule: false);
        return await command.ExecuteNonQueryAsync(token) > 0;
    }

    /// <summary>
    /// 删除报表：按编号**级联清掉引用表**，再删本体，整体一个事务。
    ///
    /// <para>
    /// 这些表之间没有外键（纯逻辑引用），级联只能在这里显式做。原先只清 `REPORT_SORT` + `REPORT`，
    /// 其余五张表会留下永远取不到的孤儿行：打印偏好、个人/组例外行、订阅、收件箱各自指向一个
    /// 不存在的报表——既不报错也不生效，是"删了但没删干净"里最难被发现的一种。
    /// 放进事务是因为删到一半失败会留下"报表还在、偏好没了"，比不删更糟。
    /// </para>
    /// </summary>
    public async Task DeleteReportAsync(string reportId, CancellationToken token)
    {
        // 表名来自下面的常量数组，不含任何外部输入（不做动态标识符拼接）。
        string[] cascadeTables =
        [
            // REPORT_USER_STATE：迁移 336 由 SYSDD_REPORT 改名而来（该表只承载用户状态：
            // 收藏/排序/最近使用，权限语义已随 ADR-024 的 R7 退役）。
            "REPORT_SORT", "REPORT_INBOX", "REPORT_SUBSCRIPTION", "REPORT_USER_STATE", "SYS_USER_REPORT_PRINT",
        ];
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(token);
        try
        {
            foreach (var table in cascadeTables)
            {
                await using var cascade = new SqlCommand(
                    $"DELETE FROM dbo.{table} WHERE REPORT_ID=@ReportId;", connection, transaction);
                cascade.Parameters.Add("@ReportId", SqlDbType.NChar, 50).Value = reportId.Trim();
                await cascade.ExecuteNonQueryAsync(token);
            }
            await using (var command = new SqlCommand(
                "DELETE FROM dbo.REPORT WHERE REPORT_ID=@ReportId;", connection, transaction))
            {
                command.Parameters.Add("@ReportId", SqlDbType.NChar, 50).Value = reportId.Trim();
                await command.ExecuteNonQueryAsync(token);
            }
            await transaction.CommitAsync(token);
        }
        catch
        {
            await transaction.RollbackAsync(token);
            throw;
        }
    }

    public async Task<int?> GetReportModuleAsync(string reportId, CancellationToken token)
    {
        // 返回的是报表的**归属模块**（REPORT.M_IDX）：权限、条件、数据集都以它为锚点
        const string sql = "SELECT M_IDX FROM dbo.REPORT WITH (NOLOCK) WHERE REPORT_ID=@ReportId;";
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = reportId.Trim();
        var value = await command.ExecuteScalarAsync(token);
        return value is null or DBNull ? null : Convert.ToInt32(value);
    }

    public async Task<List<ReportSortDraft>> ListSortsAsync(string reportId, CancellationToken token)
    {
        const string sql = """
            SELECT SERIAL_NO,LTRIM(RTRIM(ISNULL(SORT_NAME,''))),LTRIM(RTRIM(ISNULL(SORT_FIELDS,''))),
                   LTRIM(RTRIM(ISNULL(SORT_DESC,''))),LTRIM(RTRIM(ISNULL(GROUP_NAME,''))),
                   LTRIM(RTRIM(ISNULL(GROUP_FIELDS,''))),LTRIM(RTRIM(ISNULL(GROUP_DESC,'')))
            FROM dbo.REPORT_SORT WITH (NOLOCK) WHERE REPORT_ID=@ReportId ORDER BY SERIAL_NO;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = reportId.Trim();
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportSortDraft>();
        while (await reader.ReadAsync(token))
        {
            result.Add(new ReportSortDraft(
                Convert.ToInt32(reader.GetValue(0)), EmptyToNull(reader.GetString(1)), EmptyToNull(reader.GetString(2)),
                EmptyToNull(reader.GetString(3)), EmptyToNull(reader.GetString(4)), EmptyToNull(reader.GetString(5)),
                EmptyToNull(reader.GetString(6))));
        }
        return result;
    }

    public async Task CreateSortAsync(string reportId, ReportSortDraft draft, CancellationToken token)
    {
        const string sql = """
            INSERT INTO dbo.REPORT_SORT (REPORT_ID,SERIAL_NO,SORT_NAME,SORT_FIELDS,SORT_DESC,GROUP_NAME,GROUP_FIELDS,GROUP_DESC)
            VALUES (@ReportId,@SerialNo,@SortName,@SortFields,@SortDesc,@GroupName,@GroupFields,@GroupDesc);
            """;
        await ExecuteSortAsync(sql, reportId, draft, token);
    }

    public async Task<bool> UpdateSortAsync(string reportId, int serialNo, ReportSortDraft draft, CancellationToken token)
    {
        const string sql = """
            UPDATE dbo.REPORT_SORT
            SET SORT_NAME=@SortName,SORT_FIELDS=@SortFields,SORT_DESC=@SortDesc,
                GROUP_NAME=@GroupName,GROUP_FIELDS=@GroupFields,GROUP_DESC=@GroupDesc
            WHERE REPORT_ID=@ReportId AND SERIAL_NO=@SerialNo;
            """;
        return await ExecuteSortAsync(sql, reportId, draft, token, serialNo) > 0;
    }

    public async Task DeleteSortAsync(string reportId, int serialNo, CancellationToken token)
    {
        const string sql = "DELETE FROM dbo.REPORT_SORT WHERE REPORT_ID=@ReportId AND SERIAL_NO=@SerialNo;";
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = reportId.Trim();
        command.Parameters.Add("@SerialNo", SqlDbType.SmallInt).Value = (short)serialNo;
        await command.ExecuteNonQueryAsync(token);
    }

    /// <summary>模块的明细表清单（MODULE_DETAIL_TABLES，供报表绑定明细表下拉）。</summary>
    public async Task<List<ReportAdminFieldOption>> DetailTablesAsync(int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(d.T_ID)),
                   COALESCE(NULLIF(LTRIM(RTRIM(d.TITLE)),''),
                            NULLIF(LTRIM(RTRIM(t.T_DESC)),''), LTRIM(RTRIM(d.T_ID)))
            FROM dbo.MODULE_DETAIL_TABLES d WITH (NOLOCK)
            LEFT JOIN dbo.TABLES t WITH (NOLOCK) ON LTRIM(RTRIM(t.T_ID)) = LTRIM(RTRIM(d.T_ID))
            WHERE d.M_IDX = @ModuleId ORDER BY d.SORT_NO, d.T_ID;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminFieldOption>();
        while (await reader.ReadAsync(token))
        {
            result.Add(new ReportAdminFieldOption(reader.GetString(0), string.Empty, reader.GetString(1)));
        }
        return result;
    }

    public async Task<List<ReportAdminFieldOption>> FieldOptionsAsync(int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT t.T_ID,c.F_ID,COALESCE(NULLIF(LTRIM(RTRIM(c.F_DESC)),''),LTRIM(RTRIM(c.F_ID)))
            FROM (
                SELECT LTRIM(RTRIM(MASTER_TABLE)) T_ID FROM dbo.MODULES WHERE M_IDX=@ModuleId
                UNION ALL
                SELECT LTRIM(RTRIM(T_ID)) FROM dbo.MODULE_DETAIL_TABLES WITH (NOLOCK)
                WHERE M_IDX=@ModuleId AND LTRIM(RTRIM(ISNULL(T_ID,'')))<>''
            ) t
            INNER JOIN dbo.FIELDS c WITH (NOLOCK) ON c.T_ID=t.T_ID AND COALESCE(c.IS_VIRTUAL,0)=0
            WHERE EXISTS (SELECT 1 FROM sys.columns col
                          JOIN sys.objects o ON col.object_id=o.object_id AND o.type IN ('U','V')
                          JOIN sys.schemas s ON o.schema_id=s.schema_id
                          WHERE s.name=N'dbo' AND o.name=t.T_ID AND col.name=c.F_ID)
            ORDER BY t.T_ID,c.F_ID;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminFieldOption>();
        while (await reader.ReadAsync(token))
            result.Add(new ReportAdminFieldOption(reader.GetString(0).Trim(), reader.GetString(1).Trim(), reader.GetString(2)));
        return result;
    }

    public async Task<List<ReportAdminHeaderTailOption>> HeaderOptionsAsync(CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(LAYOUT_ID)),LTRIM(RTRIM(ISNULL(LAYOUT_DESC,LAYOUT_ID)))
            FROM dbo.REPORT_LAYOUT WITH (NOLOCK)
            WHERE KIND=N'HEADER' ORDER BY LAYOUT_ID;
            """;
        return await ReadIdNameAsync(sql, token);
    }

    public async Task<List<ReportAdminHeaderTailOption>> TailOptionsAsync(CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(LAYOUT_ID)),LTRIM(RTRIM(ISNULL(LAYOUT_DESC,LAYOUT_ID)))
            FROM dbo.REPORT_LAYOUT WITH (NOLOCK)
            WHERE KIND=N'TAIL' ORDER BY LAYOUT_ID;
            """;
        return await ReadIdNameAsync(sql, token);
    }

    /// <summary>可选开单公司（110101 公司基本资料）。</summary>
    public async Task<IReadOnlyList<CompanyOption>> CompanyOptionsAsync(CancellationToken token)
    {
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        return await CompanyPrintData.ReadOptionsAsync(connection, token);
    }

    /// <summary>保存校验：绑定的公司必须真实存在（不靠外键，见 ADR-036）。</summary>
    public async Task<bool> CompanyExistsAsync(string companyId, CancellationToken token)
    {
        const string sql = "SELECT TOP 1 1 FROM dbo.COMPANY WHERE COMPANY_ID=@CompanyId;";
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@CompanyId", SqlDbType.NVarChar, 20).Value = companyId.Trim();
        return await command.ExecuteScalarAsync(token) is not null;
    }

    private async Task<List<ReportAdminHeaderTailOption>> ReadIdNameAsync(string sql, CancellationToken token)
    {
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new List<ReportAdminHeaderTailOption>();
        while (await reader.ReadAsync(token))
            result.Add(new ReportAdminHeaderTailOption(reader.GetString(0).Trim(), reader.GetString(1)));
        return result;
    }

    private async Task<int> ExecuteSortAsync(
        string sql, string reportId, ReportSortDraft draft, CancellationToken token, int? serialNo = null)
    {
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = reportId.Trim();
        command.Parameters.Add("@SerialNo", SqlDbType.SmallInt).Value = (short)(serialNo ?? draft.SerialNo);
        command.Parameters.AddWithNullable("SortName", SqlDbType.NVarChar, 100, draft.SortName);
        command.Parameters.AddWithNullable("SortFields", SqlDbType.NVarChar, 1000, draft.SortFields);
        command.Parameters.AddWithNullable("SortDesc", SqlDbType.NVarChar, 2000, draft.SortDesc);
        command.Parameters.AddWithNullable("GroupName", SqlDbType.NVarChar, 100, draft.GroupName);
        command.Parameters.AddWithNullable("GroupFields", SqlDbType.NVarChar, 1000, draft.GroupFields);
        command.Parameters.AddWithNullable("GroupDesc", SqlDbType.NVarChar, 2000, draft.GroupDesc);
        return await command.ExecuteNonQueryAsync(token);
    }

    /// <summary>报表绑定的明细表必须属于归属模块的 MODULE_DETAIL_TABLES；留空表示默认首张明细表。</summary>
    private async Task EnsureDetailTableBelongsToModuleAsync(string? detailTable, int? moduleId, CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(detailTable)) return;
        var table = detailTable.Trim();
        if (!WorkbenchSql.Identifier.IsMatch(table))
            throw new ArgumentException($"明细表名无效：{table}。");
        if (moduleId is null or <= 0)
            throw new ArgumentException("配置明细表前必须先选择所属模块。");
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(
            "SELECT TOP 1 1 FROM dbo.MODULE_DETAIL_TABLES WITH (NOLOCK) WHERE M_IDX=@ModuleId AND LTRIM(RTRIM(T_ID))=@Table;",
            connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId.Value;
        command.Parameters.Add("@Table", SqlDbType.NVarChar, 100).Value = table;
        if (await command.ExecuteScalarAsync(token) is null)
            throw new ArgumentException($"明细表 {table} 不属于该模块的明细表清单。");
    }

    private static void AddReportParameters(SqlCommand command, ReportAdminDraft draft, string user, bool includeModule = true)
    {
        command.Parameters.Add("@ReportId", SqlDbType.NChar, 100).Value = draft.ReportId.Trim();
        command.Parameters.AddWithNullable("ReportName", SqlDbType.NVarChar, 200, draft.ReportName);
        if (includeModule) command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = draft.ModuleId ?? 0;
        command.Parameters.AddWithNullable("DetailTable", SqlDbType.NVarChar, 100, string.IsNullOrWhiteSpace(draft.DetailTable) ? null : draft.DetailTable.Trim());
        command.Parameters.AddWithNullable("IsoNo", SqlDbType.NVarChar, 100, draft.IsoNo);
        command.Parameters.AddWithNullable("HeaderId", SqlDbType.NChar, 20, draft.HeaderId);
        command.Parameters.AddWithNullable("FooterText", SqlDbType.NVarChar, 4000, draft.FooterText);
        command.Parameters.AddWithNullable("TailId", SqlDbType.NChar, 20, draft.TailId);
        command.Parameters.AddWithNullable("FormatId", SqlDbType.NVarChar, 64, draft.FormatId);
        // 开单公司必须是显式值：列 NOT NULL + CHECK 已在库层拒空（迁移 449），这里在仓储层也拦一次。
        var companyId = draft.CompanyId?.Trim();
        if (string.IsNullOrEmpty(companyId))
            throw new ArgumentException("必须选择开单公司（系统默认公司编号为 DEFAULT）。", nameof(draft));
        command.Parameters.Add("@CompanyId", SqlDbType.NVarChar, 20).Value = companyId;
        command.Parameters.Add("@IsDefault", SqlDbType.Bit).Value = draft.IsDefault;
        command.Parameters.AddWithNullable("Remark", SqlDbType.NVarChar, 1000, draft.Remark);
        command.Parameters.AddWithNullable("ReportFilter", SqlDbType.NVarChar, 1000, draft.ReportFilter);
        command.Parameters.Add("@User", SqlDbType.NChar, 40).Value = user.Trim();
    }

    private static string? EmptyToNull(string value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}

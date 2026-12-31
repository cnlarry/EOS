using System.Data;
using System.Globalization;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data.Workbench;

/// <summary>单号预占结果。</summary>
public sealed record NumberReservation(
    string Number,
    string BillField,
    string BillTypeField,
    string? BillType,
    string? BillCode,
    DateTime ExpiresAt);

/// <summary>保存创建时消费预占号的结果：失败原因或重新取号告警（二选一）。</summary>
internal sealed record NumberConsumeOutcome(
    string? ErrorCode = null,
    string? ErrorMessage = null,
    string? FieldKey = null,
    SaveWarning? Warning = null);

/// <summary>
/// 单号预占 / 核销 / 尾号退回。
/// 新增/复制表单打开时预占一个真实序列号（用户 + 模块唯一一条未过期预占）；
/// 保存创建只接受本人预占号并在同一事务内删除预占行；取消/返回时释放，
/// 若该号仍是序列尾号则退回 BILL_NO_SEQUENCE 一格供复用，否则只删预占行（避免重号）。
/// 业务日期跨月或单号规则签名变化时，保存期作废原预占号并按当前规则重新取号，以 warnings 提示。
/// </summary>
internal static class DocumentNumberReservationService
{
    private const int ReservationDays = 7;

    private sealed record ReservationRow(long Id, string UserId, string BillNo, string BillCode, string PeriodKey, string Title, long Serial, DateTime ExpiresAt);

    private static bool TryGetRule(WorkbenchDefinition definition, out string billField, out string billTypeField)
    {
        if (definition.BusinessRule is { AutoBillNo: true, BillNoField: { } noField, BillTypeField: { } typeField })
        {
            billField = noField;
            billTypeField = typeField;
            return true;
        }
        billField = string.Empty;
        billTypeField = string.Empty;
        return false;
    }

    public static async Task<NumberReservation?> ReserveAsync(
        DbConnectionFactory connections,
        WorkbenchDefinition definition,
        string userId,
        CancellationToken token)
    {
        if (!TryGetRule(definition, out var billField, out var billTypeField)) return null;
        var moduleId = definition.ModuleId;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(IsolationLevel.Serializable, token);

        await DeleteExpiredAsync(connection, transaction, token);
        var (billCode, expression) = await BillNoGenerator.LoadRuleAsync(connection, transaction, moduleId, token);
        if (billCode is null || expression is null)
        {
            await transaction.CommitAsync(token);
            return null;
        }
        var template = BillNoGenerator.Parse(expression, DateTime.Now);
        var billType = await BillNoGenerator.GetDefaultBillCodeAsync(connection, transaction, moduleId, token);
        if (template.Width == 0)
        {
            await transaction.CommitAsync(token);
            return new NumberReservation(template.Title, billField, billTypeField, billType, billCode, DateTime.Now.AddDays(ReservationDays));
        }

        var existing = await ReadUserReservationAsync(connection, transaction, userId.Trim(), moduleId, token);
        if (existing is not null
            && string.Equals(existing.BillCode, billCode, StringComparison.OrdinalIgnoreCase)
            && string.Equals(existing.PeriodKey, template.Period, StringComparison.Ordinal)
            && string.Equals(existing.Title, template.Title, StringComparison.Ordinal))
        {
            await transaction.CommitAsync(token);
            return new NumberReservation(existing.BillNo, billField, billTypeField, billType, billCode, existing.ExpiresAt);
        }
        if (existing is not null)
        {
            await DeleteReservationByIdAsync(connection, transaction, existing.Id, token);
        }

        var serial = await BillNoGenerator.TakeSerialAsync(connection, transaction, billCode, template, token);
        var number = template.Title + serial.ToString(CultureInfo.InvariantCulture).PadLeft(template.Width, '0');
        const string insertSql = """
            INSERT INTO dbo.DOC_NUMBER_RESERVATION
                (USER_ID, M_IDX, BILL_NO, BILL_CODE, PERIOD_KEY, TITLE, SERIAL, EXPIRES_TIME)
            OUTPUT inserted.EXPIRES_TIME
            VALUES (@UserId, @ModuleId, @BillNo, @BillCode, @Period, @Title, @Serial, DATEADD(day, @Days, SYSDATETIME()));
            """;
        await using var insert = new SqlCommand(insertSql, connection, transaction);
        insert.Parameters.Add("@UserId", SqlDbType.NVarChar, 20).Value = userId.Trim();
        insert.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        insert.Parameters.Add("@BillNo", SqlDbType.NVarChar, 100).Value = number;
        insert.Parameters.Add("@BillCode", SqlDbType.NVarChar, 20).Value = billCode;
        insert.Parameters.Add("@Period", SqlDbType.NVarChar, 16).Value = template.Period;
        insert.Parameters.Add("@Title", SqlDbType.NVarChar, 64).Value = template.Title;
        insert.Parameters.Add("@Serial", SqlDbType.BigInt).Value = serial;
        insert.Parameters.Add("@Days", SqlDbType.Int).Value = ReservationDays;
        var expires = Convert.ToDateTime(await insert.ExecuteScalarAsync(token));
        await transaction.CommitAsync(token);
        return new NumberReservation(number, billField, billTypeField, billType, billCode, expires);
    }

    public static async Task<bool> ReleaseAsync(
        DbConnectionFactory connections,
        WorkbenchDefinition definition,
        string userId,
        string? billNo,
        CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(billNo)) return false;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(token);
        var reservation = await ReadReservationByNumberAsync(connection, transaction, definition.ModuleId, billNo.Trim(), token);
        if (reservation is null || !string.Equals(reservation.UserId, userId.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            await transaction.CommitAsync(token);
            return false;
        }
        await DeleteReservationByIdAsync(connection, transaction, reservation.Id, token);
        // 仅在仍是序列尾号时退回一格，防止把已被后续号占用的空隙再次发出
        const string rollbackSql = """
            UPDATE dbo.BILL_NO_SEQUENCE
            SET CURRENT_NO = CURRENT_NO - 1
            WHERE BILL_CODE = @BillCode AND PERIOD_KEY = @Period
              AND CURRENT_NO = @Serial AND TITLE = @Title;
            """;
        await using (var rollback = new SqlCommand(rollbackSql, connection, transaction))
        {
            rollback.Parameters.Add("@BillCode", SqlDbType.NVarChar, 20).Value = reservation.BillCode;
            rollback.Parameters.Add("@Period", SqlDbType.NVarChar, 16).Value = reservation.PeriodKey;
            rollback.Parameters.Add("@Serial", SqlDbType.BigInt).Value = reservation.Serial;
            rollback.Parameters.Add("@Title", SqlDbType.NVarChar, 64).Value = reservation.Title;
            await rollback.ExecuteNonQueryAsync(token);
        }
        await transaction.CommitAsync(token);
        return true;
    }

    /// <summary>
    /// 保存创建时消费预占号：本人预占成立则删除预占行；规则签名变化则作废并重新取号（返回告警）；
    /// 被他人预占则拒绝。无预占记录（直接 API/导入）沿用原行为放行。
    /// </summary>
    public static async Task<NumberConsumeOutcome> ConsumeForCreateAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        IDictionary<string, object?> values,
        string userId,
        CancellationToken token)
    {
        if (!TryGetRule(definition, out var billField, out _)) return new NumberConsumeOutcome();
        var submitted = values.TryGetValue(billField, out var raw) ? Convert.ToString(raw, CultureInfo.InvariantCulture)?.Trim() : null;
        if (string.IsNullOrWhiteSpace(submitted)) return new NumberConsumeOutcome();

        var reservation = await ReadReservationByNumberAsync(connection, transaction, definition.ModuleId, submitted, token);
        if (reservation is null) return new NumberConsumeOutcome();
        if (!string.Equals(reservation.UserId, userId.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            if (reservation.ExpiresAt <= DateTime.Now)
            {
                await DeleteReservationByIdAsync(connection, transaction, reservation.Id, token);
                return new NumberConsumeOutcome();
            }
            return new NumberConsumeOutcome("NUMBER_RESERVED", "该单号已被其他用户预占，请重新打开新增页面获取新单号。", billField);
        }

        var (billCode, expression) = await BillNoGenerator.LoadRuleAsync(connection, transaction, definition.ModuleId, token);
        if (billCode is not null && expression is not null)
        {
            var template = BillNoGenerator.Parse(expression, DateTime.Now);
            var signatureChanged = !string.Equals(reservation.BillCode, billCode, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(reservation.PeriodKey, template.Period, StringComparison.Ordinal)
                || !string.Equals(reservation.Title, template.Title, StringComparison.Ordinal);
            if (signatureChanged)
            {
                await DeleteReservationByIdAsync(connection, transaction, reservation.Id, token);
                if (template.Width == 0)
                {
                    values[billField] = template.Title;
                    return new NumberConsumeOutcome(Warning: new SaveWarning("BILL_NO_REGENERATED", $"业务日期或单号规则已变化，已重新取号：{template.Title}。"));
                }
                var serial = await BillNoGenerator.TakeSerialAsync(connection, transaction, billCode, template, token);
                var newNo = template.Title + serial.ToString(CultureInfo.InvariantCulture).PadLeft(template.Width, '0');
                values[billField] = newNo;
                return new NumberConsumeOutcome(Warning: new SaveWarning("BILL_NO_REGENERATED", $"业务日期或单号规则已变化，已重新取号：{newNo}。"));
            }
        }
        await DeleteReservationByIdAsync(connection, transaction, reservation.Id, token);
        return new NumberConsumeOutcome();
    }

    private static async Task DeleteExpiredAsync(SqlConnection connection, SqlTransaction transaction, CancellationToken token)
    {
        await using var command = new SqlCommand("DELETE FROM dbo.DOC_NUMBER_RESERVATION WHERE EXPIRES_TIME <= SYSDATETIME();", connection, transaction);
        await command.ExecuteNonQueryAsync(token);
    }

    private static async Task<ReservationRow?> ReadUserReservationAsync(
        SqlConnection connection, SqlTransaction transaction, string userId, int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT TOP 1 RESERVATION_ID, USER_ID, BILL_NO, BILL_CODE, PERIOD_KEY, TITLE, SERIAL, EXPIRES_TIME
            FROM dbo.DOC_NUMBER_RESERVATION WITH (UPDLOCK, HOLDLOCK)
            WHERE USER_ID=@UserId AND M_IDX=@ModuleId AND EXPIRES_TIME > SYSDATETIME()
            ORDER BY RESERVATION_ID;
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@UserId", SqlDbType.NVarChar, 20).Value = userId;
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        return await ReadRowAsync(command, token);
    }

    private static async Task<ReservationRow?> ReadReservationByNumberAsync(
        SqlConnection connection, SqlTransaction transaction, int moduleId, string billNo, CancellationToken token)
    {
        const string sql = """
            SELECT RESERVATION_ID, USER_ID, BILL_NO, BILL_CODE, PERIOD_KEY, TITLE, SERIAL, EXPIRES_TIME
            FROM dbo.DOC_NUMBER_RESERVATION WITH (UPDLOCK, HOLDLOCK)
            WHERE M_IDX=@ModuleId AND BILL_NO=@BillNo;
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        command.Parameters.Add("@BillNo", SqlDbType.NVarChar, 100).Value = billNo;
        return await ReadRowAsync(command, token);
    }

    private static async Task<ReservationRow?> ReadRowAsync(SqlCommand command, CancellationToken token)
    {
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return null;
        return new ReservationRow(
            reader.GetInt64(0), reader.GetString(1).Trim(), reader.GetString(2).Trim(),
            reader.GetString(3).Trim(), reader.GetString(4).Trim(), reader.GetString(5).Trim(),
            reader.GetInt64(6), reader.GetDateTime(7));
    }

    private static async Task DeleteReservationByIdAsync(SqlConnection connection, SqlTransaction transaction, long id, CancellationToken token)
    {
        await using var command = new SqlCommand("DELETE FROM dbo.DOC_NUMBER_RESERVATION WHERE RESERVATION_ID=@Id;", connection, transaction);
        command.Parameters.Add("@Id", SqlDbType.BigInt).Value = id;
        await command.ExecuteNonQueryAsync(token);
    }
}

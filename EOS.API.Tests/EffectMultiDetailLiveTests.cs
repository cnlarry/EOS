using System.Text.Json;
using EOS.API.Data.Effects;
using EOS.API.Data.Workbench;
using EOS.API.Models;
using Microsoft.Data.SqlClient;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 多明细表下的效果/校验运行时行为（真库，事务内建临时表并在 finally 回滚，不落库）。
/// </summary>
[Collection("live-database")]
public sealed class EffectMultiDetailLiveTests
{
    private static readonly string? ConnectionString = Environment.GetEnvironmentVariable("MSSQL_ERP_CONN");

    private static async Task<SqlConnection> OpenAsync()
    {
        if (string.IsNullOrWhiteSpace(ConnectionString))
        {
            throw new InvalidOperationException("真库集成测试需要 MSSQL_ERP_CONN；未配置即失败（无连接跳过≠已验证）。");
        }
        var connection = new SqlConnection(ConnectionString);
        await connection.OpenAsync();
        return connection;
    }

    private static async Task ExecuteAsync(SqlConnection connection, SqlTransaction transaction, string sql)
    {
        await using var command = new SqlCommand(sql, connection, transaction);
        await command.ExecuteNonQueryAsync();
    }

    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement.Clone();

    [Fact]
    public async Task 主表金额汇总_跨多张明细表按表求和并按关联列映射()
    {
        await using var connection = await OpenAsync();
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync();
        try
        {
            await ExecuteAsync(connection, transaction, """
                DROP TABLE IF EXISTS dbo.AZ_EFM_M;
                DROP TABLE IF EXISTS dbo.AZ_EFM_D1;
                DROP TABLE IF EXISTS dbo.AZ_EFM_D2;
                CREATE TABLE dbo.AZ_EFM_M (DOC_TYPE varchar(10) NOT NULL, DOC_NO varchar(20) NOT NULL, AMOUNT decimal(18,2) NULL);
                CREATE TABLE dbo.AZ_EFM_D1 (DOC_TYPE varchar(10) NOT NULL, DOC_NO varchar(20) NOT NULL, AMOUNT decimal(18,2) NULL);
                CREATE TABLE dbo.AZ_EFM_D2 (FK_TYPE varchar(10) NOT NULL, FK_NO varchar(20) NOT NULL, AMOUNT decimal(18,2) NULL);
                DELETE FROM dbo.FIELDS WHERE T_ID IN ('AZ_EFM_M','AZ_EFM_D1','AZ_EFM_D2');
                INSERT INTO dbo.FIELDS (T_ID, F_ID, F_DESC, F_TYPE, NUMERIC_ROLE) VALUES
                    ('AZ_EFM_M','AMOUNT','金额','AMOUNT','AMOUNT'),
                    ('AZ_EFM_D1','AMOUNT','金额','AMOUNT','AMOUNT'),
                    ('AZ_EFM_D2','AMOUNT','金额','AMOUNT','AMOUNT');
                INSERT INTO dbo.AZ_EFM_M (DOC_TYPE,DOC_NO,AMOUNT) VALUES ('T1','N1',0),('T2','N2',0);
                INSERT INTO dbo.AZ_EFM_D1 (DOC_TYPE,DOC_NO,AMOUNT) VALUES ('T1','N1',10),('T1','N1',20),('T2','N2',3);
                INSERT INTO dbo.AZ_EFM_D2 (FK_TYPE,FK_NO,AMOUNT) VALUES ('T1','N1',5),('T1','N1',7);
                """);

            var detailTables = new[]
            {
                new WorkbenchDetailTableDefinition(1, "AZ_EFM_D1", 10, null, "DOC_TYPE;DOC_NO",
                    ["DOC_TYPE", "DOC_NO"], null, false, null, false, "D1"),
                new WorkbenchDetailTableDefinition(1, "AZ_EFM_D2", 20, null, "FK_TYPE;FK_NO",
                    ["FK_TYPE", "FK_NO"], null, false, null, false, "D2"),
            };

            var executed = await MasterAmountRollup.ApplyAsync(connection, transaction, "AZ_EFM_M",
                detailTables, ["DOC_TYPE", "DOC_NO"], ["T1", "N1"], CancellationToken.None);
            Assert.Equal(1, executed);
            // 按单据范围重算：另一张单据不受本次调用影响，需单独重算
            var executedSecond = await MasterAmountRollup.ApplyAsync(connection, transaction, "AZ_EFM_M",
                detailTables, ["DOC_TYPE", "DOC_NO"], ["T2", "N2"], CancellationToken.None);
            Assert.Equal(1, executedSecond);

            await using var read = new SqlCommand(
                "SELECT DOC_NO, AMOUNT FROM dbo.AZ_EFM_M ORDER BY DOC_NO;", connection, transaction);
            var amounts = new Dictionary<string, decimal>();
            await using var reader = await read.ExecuteReaderAsync();
            while (await reader.ReadAsync())
                amounts[reader.GetString(0)] = reader.GetDecimal(1);
            // T1 汇总两张明细表（D1 30 + D2 12）；T2 的 D2 无行，只按 D1 汇总为 3
            Assert.Equal(42m, amounts["N1"]);
            Assert.Equal(3m, amounts["N2"]);
        }
        finally
        {
            await transaction.RollbackAsync();
        }
    }

    [Fact]
    public async Task 批核明细闸_未指定表时任一张明细有行即放行_指定表只查该表()
    {
        await using var connection = await OpenAsync();
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync();
        try
        {
            await ExecuteAsync(connection, transaction, """
                DROP TABLE IF EXISTS dbo.AZ_EFG_M;
                DROP TABLE IF EXISTS dbo.AZ_EFG_D1;
                DROP TABLE IF EXISTS dbo.AZ_EFG_D2;
                CREATE TABLE dbo.AZ_EFG_M (DOC_ID varchar(20) NOT NULL);
                CREATE TABLE dbo.AZ_EFG_D1 (DOC_ID varchar(20) NOT NULL, LINE_NO int NOT NULL);
                CREATE TABLE dbo.AZ_EFG_D2 (FK_ID varchar(20) NOT NULL, LINE_NO int NOT NULL);
                INSERT INTO dbo.AZ_EFG_M (DOC_ID) VALUES ('M1');
                INSERT INTO dbo.AZ_EFG_D2 (FK_ID, LINE_NO) VALUES ('M1', 1);
                """);

            var plan = new ModuleEffectPlan(1, "AZ_EFG_M", "AZ_EFG_D1", "v1", ["DOC_ID"], [], [],
            [
                new EffectDetailTable("AZ_EFG_D1", ["DOC_ID"]),
                new EffectDetailTable("AZ_EFG_D2", ["FK_ID"]),
            ]);
            var context = new CustomValidationContext(connection, transaction, plan, ["M1"]);

            // 首表无行、第二张表有行：未指定表时"有任何明细行"即放行；显式只看首表则拒绝
            Assert.Null(await DetailRequiredOnApproveGuard.CheckAsync(context, Json("{}"), CancellationToken.None));
            Assert.Null(await DetailRequiredOnApproveGuard.CheckAsync(
                context, Json("""{"table":"AZ_EFG_D2"}"""), CancellationToken.None));
            var blocked = await DetailRequiredOnApproveGuard.CheckAsync(
                context, Json("""{"table":"AZ_EFG_D1"}"""), CancellationToken.None);
            Assert.NotNull(blocked);

            var invalid = await Assert.ThrowsAsync<EffectConfigException>(() =>
                DetailRequiredOnApproveGuard.CheckAsync(
                    context, Json("""{"table":"NO_SUCH_DETAIL"}"""), CancellationToken.None));
            Assert.Contains("不属于模块", invalid.Message);

            await ExecuteAsync(connection, transaction,
                "INSERT INTO dbo.AZ_EFG_D1 (DOC_ID, LINE_NO) VALUES ('M1', 1);");
            Assert.Null(await DetailRequiredOnApproveGuard.CheckAsync(
                context, Json("""{"table":"AZ_EFG_D1"}"""), CancellationToken.None));
        }
        finally
        {
            await transaction.RollbackAsync();
        }
    }
}

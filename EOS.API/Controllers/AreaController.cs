using System.Data;
using EOS.API.Data;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.SqlClient;

namespace EOS.API.Controllers;

/// <summary>
/// 全局行政区划字典（dbo.AREA）：统一表单 area 三级联动控件的只读数据源。
/// 已登录即可读取；不暴露写接口，也不经 FIELD_RELATION 参与关联。
/// </summary>
[ApiController, Authorize, Route("api/v1/areas")]
public sealed class AreaController(DbConnectionFactory connections) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> List(CancellationToken token)
    {
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        const string sql = """
            SELECT AREA_CODE, AREA_NAME, PARENT_CODE, CAST(AREA_LEVEL AS int)
            FROM dbo.AREA ORDER BY AREA_CODE;
            """;
        await using var command = new SqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(token);
        var rows = new List<AreaRow>();
        while (await reader.ReadAsync(token))
        {
            rows.Add(new AreaRow(
                reader.GetString(0).Trim(),
                reader.GetString(1).Trim(),
                reader.IsDBNull(2) ? null : reader.GetString(2).Trim(),
                reader.GetInt32(3)));
        }
        return Ok(rows);
    }

    private sealed record AreaRow(string AreaCode, string AreaName, string? ParentCode, int AreaLevel);
}

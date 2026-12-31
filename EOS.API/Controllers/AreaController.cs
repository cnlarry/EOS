using EOS.API.Data;
using EOS.API.Data.Workbench;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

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
        return Ok(await AreaCascadeService.ListAsync(connection, token));
    }
}

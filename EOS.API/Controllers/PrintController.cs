using System.Security.Claims;
using EOS.API.Data;
using EOS.API.Models;
using EOS.API.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace EOS.API.Controllers;

[ApiController]
[Authorize]
[Route("api/v1/print")]
public sealed class PrintController(
    PrintService service,
    PrintSettingsRepository printSettingsRepository,
    IPermissionService permissions,
    DocumentWorkbenchRepository workbench,
    WorkbenchAuditWriter auditWriter,
    ReportFormatRepository reportFormats,
    DbConnectionFactory connections,
    ILayoutRenderer layoutRenderer) : ControllerBase
{
    /// <summary>
    /// 单据 PDF：主表 + 明细 + 可选页头/表尾/打印备注，
    /// 生成前校验模块浏览权与报表级打印权；全部字段经服务端元数据过滤。
    /// </summary>
    [HttpPost("{moduleId:int}/pdf")]
    public async Task<IActionResult> Pdf(int moduleId, [FromBody] DocumentPdfRequest request, CancellationToken token)
    {
        var userId = User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (userId is null) return Unauthorized();
        var rights = (await permissions.GetAsync(userId, moduleId, token)).Rights;
        if (!rights.CanBrowse) return Forbid();
        var definition = await workbench.GetDefinitionAsync(moduleId, userId, rights.ExecuteTag,
            rights.CanViewCost, rights.CanViewSecrecy, rights.DeniedMasterFields, rights.DeniedDetailFields, token);
        if (definition is null) return NotFound();

        var settings = await printSettingsRepository.GetAsync(moduleId, userId, token);
        // 报表变体选择：请求指定时白名单校验，
        // 否则按默认报表 → 首个可打印报表回退。
        var report = settings.Reports.FirstOrDefault(item =>
                !string.IsNullOrWhiteSpace(request.ReportId) && item.ReportId == request.ReportId.Trim())
            ?? settings.Reports.FirstOrDefault(item => item.IsDefault)
            ?? settings.Reports.FirstOrDefault();
        if (report is null) return Forbid();
        var reportRights = await permissions.GetReportAsync(userId, moduleId, report.ReportId, token);
        if (!reportRights.CanPrint) return Forbid();

        // 抬头取值优先级：
        // 用户本次选择/记忆（request.HeaderId / SYS_USER_REPORT_PRINT）→ 客户默认（CLIENT.HEADER_ID，
        // 未来由 REPORT_FORM_BINDING.HEADER_ID 按单据类型 × 客户细化）→ 报表默认（REPORT.HEADER_ID）。
        var headerId = !string.IsNullOrWhiteSpace(request.HeaderId)
            ? request.HeaderId.Trim()
            : report.HeaderId ?? string.Empty;
        var tailId = string.IsNullOrWhiteSpace(request.TailId) ? report.TailId : request.TailId.Trim();
        var data = await service.GetPrintDataAsync(
            definition, request.Key, headerId, tailId, report.CompanyId,
            rights.CanViewCost, rights.CanViewSecrecy,
            rights.DeniedMasterFields, rights.DeniedDetailFields,
            CombineDataFilters(rights.DataFilter, reportRights.DataFilter), token,
            detailTableId: report.DetailTable);
        if (data is null) return NotFound();

        // 用户本次选择/记忆优先；
        // 客户默认仅兜底（请求未带页头时生效）。
        var effectiveHeaderId = !string.IsNullOrWhiteSpace(request.HeaderId)
            ? request.HeaderId.Trim()
            : data.ClientProfile?.HeaderId ?? report.HeaderId ?? string.Empty;
        // 内置版式统一走 layout.json 解释层。版式按"报表 → 模块"两级解析：
        // 报表指定了专属版式（如同一张送货单的"拣货单"版式）就用它，否则回落到模块默认版式
        // （模块号 → _card/_generic）。报表指定的编号取不到时静默回落，不让打印整条链失败。
        var package = (string.IsNullOrWhiteSpace(report.FormatId) ? null : reportFormats.GetPackage(report.FormatId))
            ?? reportFormats.GetDocumentFormat(moduleId);
        if (package is null) return NotFound();
        // 金额精度跟单据币别走（ADR-037 批 3）：日元 0 位、第纳尔 3 位，不能一律按 2 位打印
        var currId = data.Master.TryGetValue("CURR_ID", out var currValue) ? Convert.ToString(currValue) : null;
        var amountDecimals = CurrencyPrecision.DefaultDecimals;
        if (!string.IsNullOrWhiteSpace(currId))
        {
            await using var connection = connections.Create();
            await connection.OpenAsync(token);
            (amountDecimals, _) = await CurrencyPrecision.ReadAsync(connection, null, currId, token);
        }
        var pdf = layoutRenderer.Render(
            data, package.RawLayoutJson,
            new LayoutRenderContext(userId, request.ShowRemark, null, amountDecimals));
        await auditWriter.WriteBestEffortAsync(moduleId, string.Join(',', request.Key), "PRINT", $"打印 {data.Title}", userId, "PRINT", result: 1, null, token);
        return File(pdf, "application/pdf", $"{data.Title}.pdf");
    }

    /// <summary>合并多个 DATA_FILTER 表达式（交集收紧， 作用顺序：AND 组合）。</summary>
    private static string CombineDataFilters(params string?[] filters)
    {
        var parts = filters
            .Where(f => !string.IsNullOrWhiteSpace(f))
            .Select(f => $"({f!.Trim()})")
            .ToList();
        return parts.Count == 0 ? string.Empty : string.Join(" AND ", parts);
    }
}

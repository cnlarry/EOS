using System.Data;
using EOS.API.Data;
using EOS.API.Data.Workbench;
using EOS.API.Errors;
using EOS.API.Features.Import;
using EOS.API.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.SqlClient;

namespace EOS.API.Controllers;

/// <summary>
/// 统一表单「明细导入」：把文件里的行校验后追加到当前明细网格，最终仍随统一表单保存链路落库。
/// 只校验不写库：不创建单据、不写明细、不记批次审计；开关来自明细表级 DETAIL_IMPORT_ENABLED，
/// 目标明细表由 tableId 指定（缺省取第一张启用的明细表）。
/// 权限与所在表单模式一致（new → 新增权限，edit → 编辑权限）。
/// </summary>
[ApiController]
[Authorize]
[Route("api/v1/document-workbench/{moduleId:int}/detail-import")]
public sealed class DetailImportController(
    WorkbenchAccessPolicy policy,
    DbConnectionFactory connections) : ControllerBase
{
    private string? UserId => User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value;

    [HttpGet("definition")]
    public async Task<IActionResult> Definition(int moduleId, [FromQuery] string mode = "new", [FromQuery] string? tableId = null, CancellationToken token = default)
    {
        var access = await policy.AuthorizeFormAsync(UserId, moduleId, mode == "edit" ? "edit" : "new", token);
        if (!access.Allowed) return NotFound();
        var form = access.Value!.Form;
        if (ResolveImportTable(form, tableId) is not { } table) return NotFound();
        var definition = BuildDefinition(form, table);
        return Ok(definition);
    }

    [HttpPost("parse")]
    [RequestSizeLimit(ImportLimits.MaxFileBytes + 1024 * 1024)]
    public async Task<IActionResult> Parse(int moduleId, [FromQuery] string mode = "new", [FromQuery] string? tableId = null, [FromForm] IFormFile? file = null, CancellationToken token = default)
    {
        var access = await policy.AuthorizeFormAsync(UserId, moduleId, mode == "edit" ? "edit" : "new", token);
        if (!access.Allowed) return NotFound();
        var form = access.Value!.Form;
        if (ResolveImportTable(form, tableId) is null) return NotFound();
        if (file is null || file.Length == 0)
            return BadRequest(ApiProblem.BadRequest("请选择要导入的文件。", "IMPORT_FILE_REQUIRED"));
        await using var stream = file.OpenReadStream();
        return Ok(TabularFileReader.Read(file.FileName, stream));
    }

    [HttpPost("validate")]
    public async Task<IActionResult> Validate(int moduleId, [FromQuery] string mode = "new", [FromBody] DetailImportValidateRequest? request = null, CancellationToken token = default)
    {
        var access = await policy.AuthorizeFormAsync(UserId, moduleId, mode == "edit" ? "edit" : "new", token);
        if (!access.Allowed) return NotFound();
        var form = access.Value!.Form;
        if (ResolveImportTable(form, request?.TableId) is not { } table) return NotFound();
        if (request is null || request.Rows is null || request.Rows.Count == 0)
            return BadRequest(ApiProblem.BadRequest("没有可校验的数据行。", "IMPORT_NO_ROWS"));
        if (request.Rows.Count > ImportLimits.MaxRows)
            return BadRequest(ApiProblem.BadRequest($"单次导入不能超过 {ImportLimits.MaxRows} 行，请拆分后重试。", "IMPORT_TOO_MANY_ROWS"));
        var definition = BuildDefinition(form, table);
        var byKey = definition.Fields.ToDictionary(field => field.Key, StringComparer.OrdinalIgnoreCase);
        var columns = request.Columns ?? [];
        var submitted = request.Mapping ?? [];
        var length = Math.Max(columns.Count, submitted.Count);
        var mapping = new string?[length];
        for (var index = 0; index < length; index++)
        {
            var requested = index < submitted.Count ? submitted[index]?.Trim() : null;
            if (string.IsNullOrEmpty(requested)) continue;
            if (!byKey.ContainsKey(requested))
                return BadRequest(ApiProblem.BadRequest($"「{(index < columns.Count ? columns[index] : $"第 {index + 1} 列")}」映射到的字段 {requested} 不属于该模块的明细可填字段。", "IMPORT_MAPPING_INVALID"));
            mapping[index] = byKey[requested].Key;
        }
        var mappedKeys = mapping.Where(key => key is not null).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var missing = definition.RequiredKeys.Where(key => !mappedKeys.Contains(key)).ToList();
        if (missing.Count > 0)
            return BadRequest(ApiProblem.BadRequest($"必须映射必填列：{string.Join('、', missing)}。", "IMPORT_KEY_NOT_MAPPED"));

        var detailFields = table.Fields;
        var masterValues = request.MasterValues ?? new Dictionary<string, string?>();
        var outcomes = new List<ImportRowOutcome>(request.Rows.Count);
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        for (var index = 0; index < request.Rows.Count; index++)
        {
            var row = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
            // 行初值口径与「新增一行」相同：主表同名值 → 字段默认值 → 空
            foreach (var field in detailFields)
            {
                if (!field.IsVisible) continue;
                if (masterValues.TryGetValue(field.Key, out var masterValue) && !string.IsNullOrWhiteSpace(masterValue))
                    row[field.Key] = masterValue;
            }
            var source = request.Rows[index] ?? [];
            for (var column = 0; column < mapping.Length; column++)
            {
                if (mapping[column] is not { } key) continue;
                var raw = column < source.Count ? source[column] : null;
                if (string.IsNullOrWhiteSpace(raw)) continue;
                row[key] = raw;
            }
            var validation = RecordPayloadValidator.ValidateSubmitted(detailFields, row);
            if (validation.Errors.Count > 0)
            {
                outcomes.Add(Failed(index + 2, validation.Errors));
                continue;
            }
            var values = new Dictionary<string, object?>(validation.Converted, StringComparer.OrdinalIgnoreCase);
            RecordPayloadValidator.ApplyDefaults(detailFields, values);
            var finalErrors = RecordPayloadValidator.CheckRequiredAndRegex(detailFields, values).ToList();
            if (finalErrors.Count == 0)
            {
                var referenceErrors = await ReferenceGuardService.ValidateAsync(connection, null, detailFields, values, token);
                finalErrors.AddRange(referenceErrors);
            }
            if (finalErrors.Count > 0)
            {
                outcomes.Add(Failed(index + 2, finalErrors));
                continue;
            }
            outcomes.Add(new ImportRowOutcome(index + 2, true, null, null, null));
        }
        var succeeded = outcomes.Count(row => row.Ok);
        return Ok(new ImportRunResult(true, outcomes.Count, succeeded, outcomes.Count - succeeded, outcomes));
    }

    /// <summary>按 tableId 取目标明细表（缺省取第一张启用明细导入的表）；表未启用或不存在返回 null（404）。</summary>
    private static ImportTable? ResolveImportTable(FormDefinition form, string? tableId)
    {
        var requested = string.IsNullOrWhiteSpace(tableId) ? null : tableId.Trim();
        if (form.DetailTables is { Count: > 0 } tables)
        {
            var selected = requested is null
                ? tables.FirstOrDefault(table => table.DetailImportEnabled)
                : tables.FirstOrDefault(table => table.DetailImportEnabled
                    && table.TableId.Equals(requested, StringComparison.OrdinalIgnoreCase));
            return selected is null ? null : new ImportTable(selected.TableId, selected.Fields);
        }
        if (string.IsNullOrWhiteSpace(form.DetailTable) || !form.DetailImportEnabled)
        {
            return null;
        }
        if (requested is not null && !form.DetailTable.Equals(requested, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        return new ImportTable(form.DetailTable, form.DetailFields);
    }

    private sealed record ImportTable(string TableId, IReadOnlyList<FormFieldDefinition> Fields);

    private static ImportRowOutcome Failed(int rowNumber, IReadOnlyList<FieldError> errors) =>
        new(rowNumber, false, errors[0].Code, errors[0].Message,
            errors.Select(error => new ImportRowIssue(error.Field, error.Message, error.Code)).ToList());

    private static ImportDefinitionInfo BuildDefinition(FormDefinition form, ImportTable table)
    {
        var masterKeys = form.MasterPkOrder.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var masterFields = form.MasterFields.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var fields = table.Fields
            .Where(field => IsMappable(field, masterKeys))
            .Select(field => new ImportFieldInfo(
                field.Key, field.Label, field.DataType, field.DisplayFormat, field.IsRequired,
                field.IsPrimaryKey, field.IsAutoIncrement, field.MaxLength))
            .ToList();
        var required = table.Fields
            .Where(field => IsMappable(field, masterKeys) && field.IsRequired
                && string.IsNullOrWhiteSpace(field.DefaultValue)
                && !masterFields.Contains(field.Key))
            .Select(field => field.Key)
            .ToList();
        return new ImportDefinitionInfo(form.ModuleId, form.Title, form.MasterTable, fields, required, table.TableId);
    }

    private static bool IsMappable(FormFieldDefinition field, IReadOnlySet<string> masterKeys) =>
        !field.IsVirtual
        && !field.ServerFilled
        && !field.DisplayOnly
        && !field.IsAutoIncrement
        && (!field.IsReadonly || field.IsPrimaryKey)
        && !field.Key.Equals("SERIAL_NO", StringComparison.OrdinalIgnoreCase)
        && !masterKeys.Contains(field.Key);
}

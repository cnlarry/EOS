namespace EOS.API.Models;

/// <summary>报表定义维护草稿（REPORT）。</summary>
public sealed record ReportAdminDraft(
    string ReportId,
    string? ReportName,
    int? ModuleId,
    string? IsoNo,
    string? HeaderId,
    string? TailId,
    string? FooterText,
    bool IsDefault,
    string? ReportFilter,
    string? Remark,
    /// <summary>该报表专有的打印版式包编号；空 = 沿用模块默认版式。</summary>
    string? FormatId = null,
    /// <summary>开单公司（COMPANY.COMPANY_ID，110101）；必选，系统默认编号 DEFAULT。</summary>
    string? CompanyId = null,
    /// <summary>报表绑定的明细表（MODULE_DETAIL_TABLES.T_ID）；空 = 默认首张明细表。</summary>
    string? DetailTable = null);

/// <summary>可绑定的打印版式（内置格式包）：版式按模块归属，只能绑到同模块的报表上。</summary>
public sealed record ReportFormatOption(string FormatId, string Title, int ModuleId);

/// <summary>排序/分组方案维护草稿（REPORT_SORT）。</summary>
public sealed record ReportSortDraft(
    int SerialNo,
    string? SortName,
    string? SortFields,
    string? SortDesc,
    string? GroupName,
    string? GroupFields,
    string? GroupDesc);

/// <summary>可维护报表定义的模块（有 RPT 入口或已有报表定义的工作台模块）。</summary>
public sealed record ReportAdminModuleOption(int ModuleId, string Description);

/// <summary>排序/分组字段选择器选项（主表/明细表白名单字段，Table.Column + 描述）。</summary>
public sealed record ReportAdminFieldOption(string Table, string Column, string Label);

/// <summary>报表维护所需页头/表尾选项。</summary>
public sealed record ReportAdminHeaderTailOption(string Id, string Name);

using EOS.API.Models;

namespace EOS.API.Data;

/// <summary>
/// FIELDS 表单字段原始行（自 f.T_ID=目标表的物理列，已含 SYS_DEFAULT_COLUMN 顺序与主键标记）。
/// 不含高危表达式内容（CHOOSE_FILTER 等）——普通用户响应不返回这些内容。
/// </summary>
internal sealed record FormFieldRow(
    string Key,
    string Label,
    string DataType,
    int DisplayLength,
    string? DisplayFormat,
    bool IsRequired,
    int? VerifyIndex,
    string? Regex,
    string? DefaultValue,
    bool IsReadonly,
    bool IsVisible,
    bool OnlyChoose,
    bool ChooseMultiple,
    string? ChoosePage,
    IReadOnlyList<FormChooserRow> Choosers,
    bool IsVirtual,
    bool IsCost,
    bool IsSecrecy,
    bool IsAutoIncrement,
    bool CanCopy,
    bool IsPrimaryKey,
    int? MaxLength,
    string? Options = null,
    bool IsPhysical = true,
    int? TypePrecision = null,
    int? TypeScale = null,
    /// <summary>数值语义族（ADR-038）：AMOUNT/QTY/PRICE/RATE/PERCENT/NON_NUMERIC，未登记为 null。</summary>
    string? NumericRole = null,
    /// <summary>终端录入帮助（FIELDS.F_HELP）。</summary>
    string? Help = null,
    string? Placeholder = null,
    string? MinValue = null,
    string? MaxValue = null,
    string? VerifyMessage = null,
    string? RegexMessage = null,
    /// <summary>物理列类型（sys.columns，ADR-049）；虚拟/无物理列时为空。</summary>
    string? PhysicalDataType = null);

internal sealed record FormChooserRow(
    bool Active,
    string? Table,
    string? Description,
    int? ModuleId,
    string? ReturnMapping,
    string? Filter,
    int? SerialNo = null,
    /// <summary>
    /// 服务端注册数据源的键（非空即"这个字段用统一选择器的 sourceKey 分支取数"）。
    /// 由 <see cref="ChooserRepository.PreferredSourceKey"/> 按来源表映射得出：
    /// 表名只能告诉你"查哪张表"，而注册数据源还带着**排序与列白名单**，是更精确的一份事实。
    /// </summary>
    string? SourceKey = null);

/// <summary>
/// 纯字段选择逻辑（与数据库解耦，便于单元测试）。
/// 规则：
/// - 权限过滤：成本/保密（无权限剔除）、DENY_VIEW 剔除；mode=new 剔 DENY_NEW，mode=edit 剔 DENY_MODI；
/// - 虚拟字段保留标记 isVirtual 且强制只读；
/// - 必填且只读/隐藏的字段标记 serverFilled（服务端填充），隐藏且非必填的字段不进表单；
/// - 输入行顺序即表单顺序：主表行由 SQL 按 SYS_DEFAULT_COLUMN.F_IDX 排序；
/// 明细行由调用方按 DocumentWorkbench 子表列配置（用户 SYS_USER_COLUMN → 系统默认）对齐后传入。
/// </summary>
internal static class FormFieldSelector
{
    /// <summary>批核/结案状态位：即隐藏控件（chk_CONFIRM_TAG CssClass=hidden），统一不进表单。</summary>
    private static readonly IReadOnlySet<string> HiddenStatusTags = new HashSet<string>(
        WorkflowStates.LifecycleTagColumns, StringComparer.OrdinalIgnoreCase);

    /// <summary>生命周期系统列（状态位 + 经办人/日期）：浏览态一律只读显示。</summary>
    private static bool IsLifecycleSystemColumn(string key) =>
        HiddenStatusTags.Contains(key)
        || WorkflowStates.LifecycleActorColumns.Contains(key, StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// 解析 FIELDS.FORM_OPTIONS（KEY=VALUE;KEY=VALUE），非法项跳过（容错，不抛错）。
    /// 标签以 `!` 结尾表示"**可见但不可选**"（未实现的档位要让人看见，但不能被选中——
    /// 灰显比隐藏诚实：隐藏会让人以为这个能力不存在，可选则会让配置进得去、运行期没人读）。
    /// </summary>
    internal static IReadOnlyList<FormOptionItem> ParseOptions(string? raw) => FieldOptionParser.Parse(raw);

    /// <summary>旧入口保留为委托，读侧唯一实现在 <see cref="FieldOptionParser"/>。</summary>规范化选择器回填目标（去掉 txt_/cho_/dro_/chk_/lab_/hidd_ 前缀，与前端一致）。</summary>
    internal static string NormalizeChooserTarget(string target)
    {
        var trimmed = target.Trim();
        foreach (var prefix in new[] { "txt_", "cho_", "dro_", "chk_", "lab_", "hidd_" })
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return trimmed[prefix.Length..];
        }
        return trimmed;
    }

    /// <summary>
    /// 编辑态把**主档编号（主表主键）**标为只读：编号是记录对外的身份，单据、库存余额、批次账、
    /// 报表条件都按它的值引用，改写它等于把引用改断（余额与流水会挂在一个不存在的编号上）。
    ///
    /// <para>
    /// 只作用于主表字段集；新增/复制态保持可填——手填编号的主档靠它建档，自动编号的键本来就由
    /// 服务端持有；浏览态本就全只读。判定放在这里而不是 `FIELDS.IS_READONLY`：那个位与模式无关，
    /// 置 1 会把新增态一起禁掉（编号就填不了了）。
    /// </para>
    ///
    /// <para>
    /// 只读是**体验**，边界在服务端保存路径（<c>RecordPayloadValidator.CheckImmutableKeys</c> 直接拒
    /// 提交值不等于记录键的主键列）——不这么分层，构造请求仍可改编号。明细行的身份是
    /// 「主表键 + 项次」（服务端按既有项次保留），明细主键里的属性列随整行重写，故不在此列。
    /// </para>
    /// </summary>
    public static IReadOnlyList<FormFieldDefinition> LockPrimaryKeysOnEdit(
        IReadOnlyList<FormFieldDefinition> masterFields, string mode)
        => mode != "edit"
            ? masterFields
            : masterFields.Select(field => field.IsPrimaryKey ? field with { IsReadonly = true } : field).ToList();

    public static IReadOnlyList<FormFieldDefinition> Select(
        IReadOnlyList<FormFieldRow> rows,
        string mode,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedView,
        IReadOnlySet<string> deniedNew,
        IReadOnlySet<string> deniedModi)
    {
        var deniedForMode = mode == "edit" ? deniedModi : deniedNew;
        var result = new List<FormFieldDefinition>(rows.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            if (!seen.Add(row.Key)) continue; // 防御：同名元数据行只取第一条
            if (HiddenStatusTags.Contains(row.Key) && mode != "view") continue;
            // 系统列组（生命周期经办人/日期）在新增/编辑态隐藏，仅浏览态只读显示。
            if (mode != "view" && WorkflowStates.LifecycleActorColumns.Contains(row.Key, StringComparer.OrdinalIgnoreCase)) continue;
            if (row.IsCost && !canViewCost) continue;
            if (row.IsSecrecy && !canViewSecrecy) continue;
            if (deniedView.Contains(row.Key)) continue;
            if (deniedForMode.Contains(row.Key)) continue;

            // 审计列（CREATED_BY/CREATED_TIME/MODIFIED_BY/MODIFIED_TIME 与批核/结案
            // APPROVED_BY/APPROVED_TIME/FINISHED_BY/FINISHED_TIME）一律服务端持有，
            // 即使 FIELDS.IS_READONLY 误标为可编辑。
            // 自增主键与"必填且隐藏"字段也标记服务端填充。
            // 注意：必填但只读可见的字段（如 CURR_RATE 汇率，由前端选择币别后联动带出）
            // 不属于服务端填充，保留为客户端可提交字段，避免 SERVER_FILL_MISSING 误拦。
            var serverOwned = RecordPayloadValidator.IsAuditColumn(row.Key);
            // 隐藏且非必填的字段不进表单；必填但隐藏的字段标服务端填充（值由管线给）。
            // 注：字段级 FORM_CELL_ROLE 退役后，本阶段已无法判出"复合格从字段"（版式在 Select
            // 之后才施加），故不再据它保留隐藏字段——版式侧从字段的可见性由版式自身决定。
            var serverFilled = serverOwned || row.IsAutoIncrement || row.IsRequired && !row.IsVisible;
            if (!row.IsVisible && !serverFilled) continue;

            var choosers = row.Choosers
                .Where(source => source.Active && !string.IsNullOrWhiteSpace(source.Table))
                .Select(source => new FieldChooserSource(
                    source.Active,
                    source.Table,
                    source.Description,
                    source.ModuleId,
                    // FILTER_STRUCT 仅字段设置 CanSetup 可见，普通用户表单定义不下发
                    Filter: null,
                    source.ReturnMapping,
                    source.SerialNo,
                    source.SourceKey))
                .ToArray();

            var isArea = AreaFieldOptions.TryParse(row.Options, out var areaOptions);
            result.Add(new FormFieldDefinition(
                row.Key,
                row.Label,
                row.DataType,
                row.DisplayLength,
                row.DisplayFormat,
                row.IsRequired,
                row.VerifyIndex,
                row.Regex,
                row.DefaultValue,
                IsReadonly: row.IsReadonly || row.IsVirtual || serverOwned || IsLifecycleSystemColumn(row.Key),
                row.IsVisible,
                row.OnlyChoose,
                row.ChooseMultiple,
                row.ChoosePage,
                choosers,
                row.IsPrimaryKey,
                row.IsAutoIncrement,
                row.IsVirtual,
                row.IsCost,
                row.IsSecrecy,
                serverFilled,
                row.MaxLength,
                // 版面占位（页签/顺序/跨度/换行/复合格角色）由模块级版式在 Select 之后施加；
                // 幽灵从字段标记（DisplayOnly）随字段级 FORM_CELL_ROLE 退役，此处恒为 false
                Options: isArea ? [] : ParseOptions(row.Options),
                DisplayOnly: false,
                CanCopy: row.CanCopy,
                Precision: row.TypePrecision,
                Scale: row.TypeScale,
                NumericRole: row.NumericRole,
                Help: NullIfBlank(row.Help),
                Placeholder: NullIfBlank(row.Placeholder),
                MinValue: NullIfBlank(row.MinValue),
                MaxValue: NullIfBlank(row.MaxValue),
                VerifyMessage: NullIfBlank(row.VerifyMessage),
                RegexMessage: NullIfBlank(row.RegexMessage),
                Area: isArea ? new AreaFieldConfig(areaOptions.NameField, areaOptions.MaxLevel, areaOptions.RequireFull) : null,
                PhysicalDataType: NullIfBlank(row.PhysicalDataType)));
        }
        return result;
    }

    private static string? NullIfBlank(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}

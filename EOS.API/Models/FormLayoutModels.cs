namespace EOS.API.Models;

/// <summary>
/// 模块级表单版式：页签集合 + 主表与明细表字段的排列与占位。
/// 它是**模块级事实**（同一物理表被多个模块共用时各模块版式互不影响），随工作台定义一起进快照。
/// 定制粒度是「模块 × 表」：某表一旦有版式行，该表在表单上的字段集即完全由它决定，
/// 未列出的字段视为「未加入表单」，不再回落到字段级的既有配置。
///
/// **栅格列数不在这里**：一行几列是页签级事实（<see cref="FormTabDefinition.Columns"/>，
/// 库内 `MODULE_FORM_TAB.LAYOUT_COLUMNS` NOT NULL DEFAULT 4），模块级那一层自迁移 319 起不存在。
/// </summary>
/// <summary>一张明细表的版式段：行集合 + 该表是否已定制（无行 = 未定制，按元数据顺序渲染）。</summary>
public sealed record FormDetailTableLayout(
    string TableId,
    IReadOnlyList<FormDetailLayoutRow> Rows,
    bool Customized = false);

public sealed record FormLayoutDefinition(
    IReadOnlyList<FormTabDefinition> Tabs,
    IReadOnlyList<FormLayoutRow> Master,
    IReadOnlyList<FormDetailLayoutRow> Detail,
    bool MasterCustomized = false,
    bool DetailCustomized = false,
    /// <summary>全部明细表的版式段（按 MODULE_DETAIL_TABLES 顺序；旧快照可能为 null，按首表 Detail 段回落）。</summary>
    IReadOnlyList<FormDetailTableLayout>? DetailTables = null);

/// <summary>主表字段的版式行（页签 / 顺序 / 占位 / 复合格 / 分节 / 表单内隐藏）。</summary>
public sealed record FormLayoutRow(
    string Key,
    int TabNo,
    int OrderNo,
    int Span,
    int RowSpan,
    bool NewLine,
    string? SectionId,
    string? CellGroup,
    int CellRole,
    bool Hidden,
    string? CellTitle = null);

/// <summary>明细字段的版式行：明细是网格，只消费列顺序与列显隐。</summary>
public sealed record FormDetailLayoutRow(
    string Key, int OrderNo, bool Hidden,
    string? CellGroup = null, int CellRole = 0, string? CellTitle = null);

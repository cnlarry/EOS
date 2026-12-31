namespace EOS.API.Data.Metadata;

/// <summary>
/// 显示型虚拟字段的结构化来源关系：`FIELD_RELATION` 中 `RELATION_KIND='DISPLAY'` 的行。
/// FROM = 基表 + 显示字段（is_virtual=1、无物理列），TO = QUERY_RELATION 白名单内的来源表/别名 + 列。
/// 运行时把结构化关系还原成同一条受控单引用（表.列），继续交给 VirtualColumnResolver 解析；
/// 未迁移的存量字段仍走 FIELDS.VIRTUAL_EXP。
/// </summary>
internal static class FieldDisplayRelation
{
    public const string Kind = "DISPLAY";

    /// <summary>读取显示关系的 OUTER APPLY 片段（固定别名 f=字段行、dr=显示关系）。</summary>
    public const string OuterApplySql = """
        OUTER APPLY (SELECT TOP (1) TO_TABLE, TO_COLUMN
                     FROM dbo.FIELD_RELATION
                     WHERE RELATION_KIND = N'DISPLAY'
                       AND LTRIM(RTRIM(FROM_TABLE)) = LTRIM(RTRIM(f.T_ID))
                       AND LTRIM(RTRIM(FROM_COLUMN)) = LTRIM(RTRIM(f.F_ID))
                     ORDER BY TO_TABLE, TO_COLUMN) dr
        """;

    /// <summary>有效虚拟表达式：结构化显示关系优先于自由 VIRTUAL_EXP（已迁移字段 VIRTUAL_EXP 为空）。</summary>
    public const string EffectiveExpressionSql =
        "COALESCE(CASE WHEN dr.TO_TABLE IS NOT NULL THEN LTRIM(RTRIM(dr.TO_TABLE)) + N'.' + LTRIM(RTRIM(dr.TO_COLUMN)) END, NULLIF(LTRIM(RTRIM(f.VIRTUAL_EXP)),''))";

    /// <summary>判断字段是否有结构化显示关系（无需读取 TO_TABLE 时用于过滤）。</summary>
    public const string ExistsSql =
        "EXISTS (SELECT 1 FROM dbo.FIELD_RELATION r WHERE r.RELATION_KIND = N'DISPLAY' AND LTRIM(RTRIM(r.FROM_TABLE)) = LTRIM(RTRIM(f.T_ID)) AND LTRIM(RTRIM(r.FROM_COLUMN)) = LTRIM(RTRIM(f.F_ID)))";

    /// <summary>简单单引用（跨表展示）判定：与 VirtualColumnResolver 的单引用口径一致。</summary>
    public static bool IsSimpleReference(string? expression) =>
        VirtualExpressionParser.TryParseExpression(expression, out _, out _);
}

-- ============================================================================
-- 492：退役 FIELDS.NUMERIC_ROLE 兼容列
-- ----------------------------------------------------------------------------
-- 依据 docs/decisions/ADR-049-字段类型抽象化.md D5：抽象类型已成为唯一类型真源，
-- 兼容列的全部读点（运行期校验、字段设置、列表/表单/明细网格/搜索/报表/打印、
-- 主表金额汇总）均已迁到 F_TYPE，定义快照已全量重发布且无静默落后。
--
-- 本迁移删除过渡期的兼容列。删前先核对兼容列仍与类型推导一致（五个语义族=同名，
-- 其余 NULL），有漂移即中止，避免带着不一致的状态删列；列已不存在时直接跳过。
-- 该列此前不进入任何已发布快照的序列化形状（定义里字段仅以 [JsonIgnore] 持有），
-- 故删列不需要重新发布快照。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51600, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.FIELDS', N'U') IS NULL
    THROW 51601, N'dbo.FIELDS 不存在，无法退役数值语义兼容列。', 1;

BEGIN TRANSACTION;

IF COL_LENGTH(N'dbo.FIELDS', N'NUMERIC_ROLE') IS NOT NULL
BEGIN
    IF EXISTS (
        SELECT 1
          FROM dbo.FIELDS AS f
         WHERE ISNULL(f.NUMERIC_ROLE, N'') COLLATE Latin1_General_CS_AS <>
               ISNULL(CASE
                   WHEN f.F_TYPE COLLATE Latin1_General_CS_AS IN
                        (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
                   THEN UPPER(LTRIM(RTRIM(f.F_TYPE)))
                   ELSE N''
               END, N'') COLLATE Latin1_General_CS_AS)
        THROW 51602, N'FIELDS.NUMERIC_ROLE 与 F_TYPE 推导值不一致，拒绝删列；先执行迁移 486 并核对漂移。', 1;

    ALTER TABLE dbo.FIELDS DROP COLUMN [NUMERIC_ROLE];
    PRINT N'[492] 已删除 FIELDS.NUMERIC_ROLE 兼容列。';
END
ELSE
    PRINT N'[492] FIELDS.NUMERIC_ROLE 不存在，跳过。';

IF COL_LENGTH(N'dbo.FIELDS', N'NUMERIC_ROLE') IS NOT NULL
    THROW 51603, N'FIELDS.NUMERIC_ROLE 删除失败。', 1;

COMMIT TRANSACTION;

PRINT N'[492] 完成：数值语义统一由 FIELDS.F_TYPE 承载，NUMERIC_ROLE 兼容列已退役。';

-- ============================================================================
-- DISPLAY 显示关系唯一约束
-- ----------------------------------------------------------------------------
-- 同一显示字段（FROM_TABLE + FROM_COLUMN）只允许一条 DISPLAY 关系，
-- 避免多条关系并存时有效表达式取值不稳定；唯一索引按 RELATION_KIND 过滤，
-- 不影响 READ / EFFECT 两类既有边。幂等：索引已存在即跳过。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51500, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF EXISTS (
    SELECT 1 FROM dbo.FIELD_RELATION WITH (NOLOCK)
    WHERE RELATION_KIND = N'DISPLAY'
    GROUP BY LTRIM(RTRIM(FROM_TABLE)), LTRIM(RTRIM(FROM_COLUMN))
    HAVING COUNT(*) > 1)
    THROW 51501, N'存在同一显示字段的多条 DISPLAY 关系，无法建立唯一约束。', 1;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.FIELD_RELATION')
      AND name = N'UX_FIELD_RELATION_DISPLAY')
BEGIN
    CREATE UNIQUE INDEX UX_FIELD_RELATION_DISPLAY
        ON dbo.FIELD_RELATION (FROM_TABLE, FROM_COLUMN)
        WHERE RELATION_KIND = N'DISPLAY';
END

PRINT N'== 487 DISPLAY 关系唯一约束就绪 ==';

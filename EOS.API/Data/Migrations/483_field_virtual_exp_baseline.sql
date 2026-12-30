-- ============================================================================
-- 显示型虚拟字段结构化关系承载与存量自由表达式基线
-- ----------------------------------------------------------------------------
-- 两件事：
--   ① FIELD_RELATION 复用：FIELD_RELATION 增加 DISPLAY 关系索引，承载
--      「基表字段 -> 来源表/别名.列」的结构化显示来源（RELATION_KIND='DISPLAY'），
--      替代显示型单引用自由 VIRTUAL_EXP；READ / EFFECT 两类既有边不受影响。
--   ② 存量豁免基线：FIELD_VIRTUAL_EXP_BASELINE 记录迁移前所有存量虚拟表达式原文
--      （迁移时从 FIELDS 快照落库），服务端只对「同字段 + 原文一致」的存量显示型
--      自由表达式豁免；新增或改动后的显示型自由表达式一律拒绝。
-- 幂等：对象/索引/基线条目均按存在性判断，可重复执行。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51483, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.FIELD_RELATION', N'U') IS NULL
    THROW 51484, N'dbo.FIELD_RELATION 不存在，无法承载结构化显示关系。', 1;

BEGIN TRANSACTION;

IF OBJECT_ID(N'dbo.FIELD_VIRTUAL_EXP_BASELINE', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.FIELD_VIRTUAL_EXP_BASELINE (
        T_ID NVARCHAR(100) NOT NULL,
        F_ID NVARCHAR(100) NOT NULL,
        VIRTUAL_EXP NVARCHAR(500) NOT NULL,
        CREATED_TIME DATETIME2 NOT NULL CONSTRAINT DF_FIELD_VIRTUAL_EXP_BASELINE_CREATED DEFAULT (SYSDATETIME()),
        CONSTRAINT PK_FIELD_VIRTUAL_EXP_BASELINE PRIMARY KEY CLUSTERED (T_ID, F_ID)
    );
END

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID(N'dbo.FIELD_RELATION')
                 AND name = N'IX_FIELD_RELATION_DISPLAY')
BEGIN
    CREATE INDEX IX_FIELD_RELATION_DISPLAY
        ON dbo.FIELD_RELATION (FROM_TABLE, FROM_COLUMN)
        WHERE RELATION_KIND = N'DISPLAY';
END

-- 基线快照：把当前全部非空虚拟表达式按字段原文落库（含已/未迁移字段；迁移脚本随后清空显示型字段的 VIRTUAL_EXP）。
INSERT INTO dbo.FIELD_VIRTUAL_EXP_BASELINE (T_ID, F_ID, VIRTUAL_EXP)
SELECT LTRIM(RTRIM(f.T_ID)), LTRIM(RTRIM(f.F_ID)), LTRIM(RTRIM(f.VIRTUAL_EXP))
FROM dbo.FIELDS f WITH (NOLOCK)
WHERE COALESCE(f.IS_VIRTUAL, 0) = 1
  AND LTRIM(RTRIM(ISNULL(f.VIRTUAL_EXP, N''))) <> N''
  AND NOT EXISTS (
      SELECT 1 FROM dbo.FIELD_VIRTUAL_EXP_BASELINE b
      WHERE b.T_ID = LTRIM(RTRIM(f.T_ID)) AND b.F_ID = LTRIM(RTRIM(f.F_ID)));

IF EXISTS (
    SELECT 1
    FROM dbo.FIELDS f WITH (NOLOCK)
    WHERE COALESCE(f.IS_VIRTUAL, 0) = 1
      AND LTRIM(RTRIM(ISNULL(f.VIRTUAL_EXP, N''))) <> N''
      AND NOT EXISTS (
          SELECT 1 FROM dbo.FIELD_VIRTUAL_EXP_BASELINE b
          WHERE b.T_ID = LTRIM(RTRIM(f.T_ID)) AND b.F_ID = LTRIM(RTRIM(f.F_ID))))
    THROW 51485, N'FIELD_VIRTUAL_EXP_BASELINE 未覆盖全部存量虚拟表达式。', 1;

COMMIT TRANSACTION;

PRINT N'== 483 结构化显示关系承载与存量虚拟表达式基线就绪 ==';

-- ============================================================================
-- 撤回无法受控解析的显示关系（恢复基线 VIRTUAL_EXP）
-- ----------------------------------------------------------------------------
-- 迁移 484 把显示型单引用统一迁为 FIELD_RELATION(RELATION_KIND='DISPLAY')；
-- 其中 8 条存量表达式所引用的来源表/列或 QUERY_RELATION 无法按受控解析规则命中
-- （框架表改名后遗留的失效引用：来源表不存在、来源列不在物理表、或 QUERY_RELATION
-- 基表名与 FIELDS.T_ID 不一致）。这类字段在迁移前也不会进入运行时取值，保持原样
-- 更安全：撤回 DISPLAY 关系并从基线恢复原 VIRTUAL_EXP，继续走存量豁免。
-- 幂等：按存在性判断，可重复执行。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51495, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.FIELD_VIRTUAL_EXP_BASELINE', N'U') IS NULL
    THROW 51496, N'dbo.FIELD_VIRTUAL_EXP_BASELINE 不存在，无法恢复存量表达式。', 1;

BEGIN TRANSACTION;

DECLARE @revert TABLE (T_ID NVARCHAR(100) NOT NULL, F_ID NVARCHAR(100) NOT NULL, PRIMARY KEY (T_ID, F_ID));
INSERT INTO @revert (T_ID, F_ID) VALUES
    (N'REPORT_USER_STATE', N'REPORT_NAME'),
    (N'SYS_GROUP_MODULE_PERMISSION', N'EXEC_TYPE'),
    (N'SYS_REPORT_PARAMETER', N'F_NAME'),
    (N'SYS_USER_ACCOUNT', N'SIR_NAME'),
    (N'SYS_USER_GROUP_MEMBER', N'EMP_NAME'),
    (N'SYS_USER_GROUP_MEMBER', N'G_DESC'),
    (N'SYS_USER_MODULE_PERMISSION', N'EXEC_TYPE'),
    (N'WF_APPROVE', N'EMP_NAME');

IF EXISTS (
    SELECT 1 FROM @revert v
    WHERE NOT EXISTS (SELECT 1 FROM dbo.FIELD_VIRTUAL_EXP_BASELINE b WITH (NOLOCK)
                      WHERE b.T_ID = v.T_ID AND b.F_ID = v.F_ID))
    THROW 51497, N'基线缺少待恢复字段的表达式原文。', 1;

UPDATE f
SET VIRTUAL_EXP = b.VIRTUAL_EXP,
    MODIFIED_BY = N'migration-485',
    MODIFIED_TIME = SYSDATETIME()
FROM dbo.FIELDS f
JOIN @revert v ON LTRIM(RTRIM(f.T_ID)) = v.T_ID AND LTRIM(RTRIM(f.F_ID)) = v.F_ID
JOIN dbo.FIELD_VIRTUAL_EXP_BASELINE b WITH (NOLOCK)
  ON b.T_ID = v.T_ID AND b.F_ID = v.F_ID
WHERE EXISTS (SELECT 1 FROM dbo.FIELD_RELATION r WITH (NOLOCK)
              WHERE r.RELATION_KIND = N'DISPLAY'
                AND LTRIM(RTRIM(r.FROM_TABLE)) = v.T_ID
                AND LTRIM(RTRIM(r.FROM_COLUMN)) = v.F_ID);

DELETE r
FROM dbo.FIELD_RELATION r
JOIN @revert v ON LTRIM(RTRIM(r.FROM_TABLE)) = v.T_ID AND LTRIM(RTRIM(r.FROM_COLUMN)) = v.F_ID
WHERE r.RELATION_KIND = N'DISPLAY';

IF EXISTS (
    SELECT 1 FROM @revert v
    JOIN dbo.FIELDS f WITH (NOLOCK)
      ON LTRIM(RTRIM(f.T_ID)) = v.T_ID AND LTRIM(RTRIM(f.F_ID)) = v.F_ID
    WHERE LTRIM(RTRIM(ISNULL(f.VIRTUAL_EXP, N''))) = N'')
    THROW 51498, N'待恢复字段的 VIRTUAL_EXP 未恢复。', 1;

IF EXISTS (
    SELECT 1 FROM dbo.FIELD_RELATION r
    JOIN @revert v ON LTRIM(RTRIM(r.FROM_TABLE)) = v.T_ID AND LTRIM(RTRIM(r.FROM_COLUMN)) = v.F_ID
    WHERE r.RELATION_KIND = N'DISPLAY')
    THROW 51499, N'失效的显示关系未清理。', 1;

COMMIT TRANSACTION;

PRINT N'== 485 已撤回 8 条无法解析的显示关系并恢复基线表达式 ==';

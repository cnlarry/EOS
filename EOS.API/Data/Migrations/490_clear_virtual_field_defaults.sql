-- ============================================================================
-- 490：清理虚拟字段上的历史默认值（DFT_VALUE）
-- ----------------------------------------------------------------------------
-- 依据 docs/decisions/ADR-049-字段类型抽象化.md D4：虚拟字段的值由表达式或显示关系派生，
-- 不接受默认值（运行期 ApplyDefaults 跳过 IS_VIRTUAL，字段保存也会清空）。
-- 存量里仍有一批虚拟字段残留 DFT_VALUE（历史批次误填的 KG/PCS/单位/数字等），
-- 类型抽象化后数值型虚拟字段的脏默认值会被发布校验的 dft_value_convertible 拦下
-- （如 CUS_MATERIN_D.UNIT_RATE 的 DFT_VALUE='KG' 且 F_TYPE=DECIMAL）。
-- 本迁移把这些虚拟字段默认值统一清空，并按受影响表标记相关模块待重新发布。
-- 幂等：按当前非空默认值更新，可重复执行。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51530, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.FIELDS', N'U') IS NULL
    THROW 51531, N'dbo.FIELDS 不存在，无法执行虚拟字段默认值清理。', 1;

BEGIN TRANSACTION;

DECLARE @affected TABLE (T_ID NVARCHAR(100) NOT NULL PRIMARY KEY);
INSERT INTO @affected (T_ID)
SELECT DISTINCT LTRIM(RTRIM(T_ID))
FROM dbo.FIELDS
WHERE COALESCE(IS_VIRTUAL, 0) = 1
  AND LTRIM(RTRIM(ISNULL(DFT_VALUE, N''))) <> N'';
DECLARE @affectedCount INT = (SELECT COUNT(*) FROM @affected);

UPDATE dbo.FIELDS
SET DFT_VALUE = NULL,
    MODIFIED_BY = N'migration-490',
    MODIFIED_TIME = SYSDATETIME()
WHERE COALESCE(IS_VIRTUAL, 0) = 1
  AND LTRIM(RTRIM(ISNULL(DFT_VALUE, N''))) <> N'';

IF EXISTS (
    SELECT 1 FROM dbo.FIELDS
    WHERE COALESCE(IS_VIRTUAL, 0) = 1
      AND LTRIM(RTRIM(ISNULL(DFT_VALUE, N''))) <> N'')
    THROW 51532, N'虚拟字段仍存在非空 DFT_VALUE。', 1;

MERGE dbo.WORKBENCH_MODULE_DIRTY AS t
USING (
    SELECT DISTINCT m.M_IDX
    FROM dbo.MODULES m
    JOIN dbo.V_MODULE_NODE n ON n.M_IDX = m.M_IDX AND n.NODE_KIND = N'WORKBENCH'
    WHERE EXISTS (
        SELECT 1 FROM @affected a
        WHERE a.T_ID = LTRIM(RTRIM(ISNULL(m.MASTER_TABLE, N'')))
           OR EXISTS (SELECT 1 FROM dbo.MODULE_DETAIL_TABLES d WITH (NOLOCK)
                      WHERE d.M_IDX = m.M_IDX AND LTRIM(RTRIM(ISNULL(d.T_ID, N''))) = a.T_ID))
) AS s ON t.M_IDX = s.M_IDX
WHEN MATCHED THEN UPDATE SET DIRTY_TAG = 1, MODIFIED_BY = N'migration-490', MODIFIED_TIME = SYSDATETIME()
WHEN NOT MATCHED THEN INSERT (M_IDX, DIRTY_TAG, MODIFIED_BY, MODIFIED_TIME)
    VALUES (s.M_IDX, 1, N'migration-490', SYSDATETIME());

COMMIT TRANSACTION;

PRINT N'== 490 已清理虚拟字段残留默认值，受影响表数：' + CONVERT(NVARCHAR(12), @affectedCount) + N' ==';

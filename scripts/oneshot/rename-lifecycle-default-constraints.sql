-- 一次性｜锚点：ADR-043 §4.3（旧生命周期列约束名/索引名收口）
-- ----------------------------------------------------------------------------
-- 迁移 451 只改了列名，默认约束名与索引名仍带旧生命周期列名（CREATE_PERSON /
-- CREATE_DATE / CONFIRM_TAG / FINISHED_TAG 等）。本脚本把父列已是新生命周期列的
-- 默认约束统一改名为 DF_<表>_<新列名>，并把仍带旧词 CONFIRM 的复合索引名改为新词；
-- 纯元数据操作，不改数据与列定义，可重复执行。
--
-- 排除：MODULE_BUSINESS_ACTION.CONFIRM_TAG（自定义动作“点击前确认”的配置位，列名未改）。
-- 改名走 sp_rename；索引只在旧名存在且新名不存在时执行；任一目标名冲突即整体回滚。
-- 执行后必须重导出 db/bootstrap/10_schema.sql（与库内结构基线同一批）。
-- ----------------------------------------------------------------------------
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51600, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

BEGIN TRANSACTION;

DECLARE @old TABLE (OldName sysname PRIMARY KEY);
INSERT @old (OldName) VALUES
    (N'CREATE_PERSON'), (N'CREATE_DATE'), (N'CREATE_BY'), (N'CREATED_AT'), (N'CREATED_DATE'),
    (N'LAST_UPDATE_BY'), (N'LAST_UPDATE_DATE'), (N'LAST_MODIFIED_BY'), (N'LAST_MODIFIED_AT'),
    (N'UPDATED_BY'), (N'UPDATED_AT'),
    (N'CONFIRM_PERSON'), (N'CONFIRM_DATE'), (N'CONFIRM_TAG'),
    (N'FINISHED_PERSON'), (N'FINISHED_DATE'), (N'FINISHED_TAG'),
    (N'CONFIRMED_BY'), (N'CONFIRMED_DATE');

DECLARE @newCols TABLE (Name sysname PRIMARY KEY);
INSERT @newCols (Name) VALUES
    (N'CREATED_BY'), (N'CREATED_TIME'), (N'MODIFIED_BY'), (N'MODIFIED_TIME'),
    (N'APPROVED_BY'), (N'APPROVED_TIME'), (N'APPROVED'),
    (N'FINISHED_BY'), (N'FINISHED_TIME'), (N'FINISHED');

IF OBJECT_ID(N'tempdb..#pending_constraints') IS NOT NULL DROP TABLE #pending_constraints;
SELECT
    dc.object_id AS ConstraintObjectId,
    dc.name AS OldName,
    N'DF_' + t.name + N'_' + c.name AS NewName
INTO #pending_constraints
FROM sys.default_constraints dc
JOIN sys.tables t ON t.object_id = dc.parent_object_id
JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
WHERE c.name IN (SELECT Name FROM @newCols)
  AND NOT (t.name = N'MODULE_BUSINESS_ACTION' AND c.name = N'CONFIRM_TAG')
  AND EXISTS (SELECT 1 FROM @old o WHERE dc.name LIKE N'%' + o.OldName + N'%');

IF EXISTS (
    SELECT 1
    FROM #pending_constraints p
    JOIN sys.default_constraints d ON d.name = p.NewName AND d.object_id <> p.ConstraintObjectId
)
BEGIN
    DECLARE @dup nvarchar(300) = (
        SELECT TOP 1 CONCAT(p.OldName, N' -> ', p.NewName)
        FROM #pending_constraints p
        JOIN sys.default_constraints d ON d.name = p.NewName AND d.object_id <> p.ConstraintObjectId);
    THROW 51601, @dup, 1;
END

IF EXISTS (SELECT 1 FROM #pending_constraints WHERE LEN(NewName) > 128)
    THROW 51602, N'目标默认约束名超过 128 字符，无法自动改名。', 1;

DECLARE @renamedConstraints int = 0;
DECLARE @oldName sysname, @newName sysname;
DECLARE constraint_cursor CURSOR LOCAL FAST_FORWARD FOR
    SELECT OldName, NewName FROM #pending_constraints ORDER BY OldName;
OPEN constraint_cursor;
FETCH NEXT FROM constraint_cursor INTO @oldName, @newName;
WHILE @@FETCH_STATUS = 0
BEGIN
    EXEC sp_rename @oldName, @newName;
    SET @renamedConstraints += 1;
    FETCH NEXT FROM constraint_cursor INTO @oldName, @newName;
END
CLOSE constraint_cursor;
DEALLOCATE constraint_cursor;

-- 仍带旧词 CONFIRM 的索引名（列已是 APPROVED / FINISHED）：显式改名，旧名不存在时按已完成跳过。
DECLARE @renamedIndexes int = 0;
IF EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.COP_ACCOUNT_M') AND name = N'IX_COP_ACCOUNT_M_CONFIRM_FINISHED')
BEGIN
    IF EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE object_id = OBJECT_ID(N'dbo.COP_ACCOUNT_M') AND name = N'IX_COP_ACCOUNT_M_APPROVED_FINISHED')
        THROW 51603, N'索引目标名 IX_COP_ACCOUNT_M_APPROVED_FINISHED 已存在。', 1;
    EXEC sp_rename N'dbo.COP_ACCOUNT_M.IX_COP_ACCOUNT_M_CONFIRM_FINISHED', N'IX_COP_ACCOUNT_M_APPROVED_FINISHED', N'INDEX';
    SET @renamedIndexes += 1;
END

-- 自证：生命周期新列上不得再有带旧词默认约束；目标索引名已到位（或本就不存在）。
IF EXISTS (
    SELECT 1
    FROM sys.default_constraints dc
    JOIN sys.tables t ON t.object_id = dc.parent_object_id
    JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
    WHERE c.name IN (SELECT Name FROM @newCols)
      AND NOT (t.name = N'MODULE_BUSINESS_ACTION' AND c.name = N'CONFIRM_TAG')
      AND EXISTS (SELECT 1 FROM @old o WHERE dc.name LIKE N'%' + o.OldName + N'%')
)
    THROW 51604, N'仍有默认约束名含旧生命周期列名。', 1;

IF EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.COP_ACCOUNT_M') AND name = N'IX_COP_ACCOUNT_M_CONFIRM_FINISHED')
    THROW 51605, N'索引 IX_COP_ACCOUNT_M_CONFIRM_FINISHED 仍未改名。', 1;

COMMIT TRANSACTION;

PRINT CONCAT(N'RENAMED_CONSTRAINTS=', @renamedConstraints, N'; RENAMED_INDEXES=', @renamedIndexes);

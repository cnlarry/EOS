/*
    多明细表模型 P4：删除 MODULES 旧单明细列与对应元数据登记。
    唯一真源为 MODULE_DETAIL_TABLES（迁移 480 建表并回填）。
    - 删列前先按列动态删除默认约束；幂等：列/约束/元数据行不存在即跳过。
    - 清理 FIELDS 中 MODULES 旧列的字段登记，以及 4 个指向 MODULES.DETAIL_TABLE 的虚拟字段，
      并从 FIELD_DATASOURCE 回填映射/过滤条件中摘掉已不存在的列，避免字段维护与选择器露出悬空引用。
*/

SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51483, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

DECLARE @tableId INT = OBJECT_ID(N'dbo.MODULES');
IF @tableId IS NULL
    THROW 51484, N'dbo.MODULES 不存在，无法执行 P4 清理。', 1;

DECLARE @columns TABLE (name sysname NOT NULL);
INSERT INTO @columns (name)
VALUES (N'DETAIL_TABLE'), (N'DETAIL_NO_FIELDS'), (N'DETAIL_NO_SAVE'), (N'NOT_BACK_FIELDS'), (N'DETAIL_IMPORT_ENABLED');

DECLARE @name sysname, @constraint sysname, @sql NVARCHAR(MAX);
DECLARE cleanup CURSOR LOCAL FAST_FORWARD FOR SELECT name FROM @columns;
OPEN cleanup;
FETCH NEXT FROM cleanup INTO @name;
WHILE @@FETCH_STATUS = 0
BEGIN
    IF COL_LENGTH(N'dbo.MODULES', @name) IS NOT NULL
    BEGIN
        SET @constraint = NULL;
        SELECT @constraint = dc.name
        FROM sys.default_constraints dc
        JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
        WHERE dc.parent_object_id = @tableId AND c.name = @name;

        IF @constraint IS NOT NULL
        BEGIN
            SET @sql = N'ALTER TABLE dbo.MODULES DROP CONSTRAINT ' + QUOTENAME(@constraint) + N';';
            EXEC sp_executesql @sql;
        END

        SET @sql = N'ALTER TABLE dbo.MODULES DROP COLUMN ' + QUOTENAME(@name) + N';';
        EXEC sp_executesql @sql;
    END
    FETCH NEXT FROM cleanup INTO @name;
END
CLOSE cleanup;
DEALLOCATE cleanup;

/* 字段登记清理：MODULES 旧列 + 4 个引用 MODULES.DETAIL_TABLE 的虚拟字段 */
DELETE FROM dbo.FIELDS
WHERE T_ID = N'MODULES'
  AND F_ID IN (N'DETAIL_TABLE', N'DETAIL_NO_FIELDS', N'DETAIL_NO_SAVE', N'NOT_BACK_FIELDS', N'DETAIL_IMPORT_ENABLED');

DELETE FROM dbo.FIELDS
WHERE VIRTUAL_EXP = N'MODULES.DETAIL_TABLE';

IF OBJECT_ID(N'dbo.SYSQL_DEFAULT', N'U') IS NOT NULL
BEGIN
    DELETE FROM dbo.SYSQL_DEFAULT
    WHERE T_ID = N'MODULES'
      AND F_ID IN (N'DETAIL_TABLE', N'DETAIL_NO_FIELDS', N'DETAIL_NO_SAVE', N'NOT_BACK_FIELDS', N'DETAIL_IMPORT_ENABLED');
END

/* 选择器回填映射/过滤条件摘掉已删除的列（不保留悬空引用） */
IF OBJECT_ID(N'dbo.FIELD_DATASOURCE', N'U') IS NOT NULL
BEGIN
    UPDATE dbo.FIELD_DATASOURCE
    SET RETURN_ITEMS = REPLACE(RETURN_ITEMS, N'{"target":"OPER_DETAIL_TABLE","column":"DETAIL_TABLE"},', N'')
    WHERE ISNULL(RETURN_ITEMS, N'') LIKE N'%{"target":"OPER_DETAIL_TABLE","column":"DETAIL_TABLE"}%';

    UPDATE dbo.FIELD_DATASOURCE
    SET RETURN_ITEMS = REPLACE(RETURN_ITEMS, N',{"target":"DETAIL_TABLE","column":"DETAIL_TABLE"}', N'')
    WHERE ISNULL(RETURN_ITEMS, N'') LIKE N'%{"target":"DETAIL_TABLE","column":"DETAIL_TABLE"}%';

    UPDATE dbo.FIELD_DATASOURCE
    SET FILTER_STRUCT = REPLACE(FILTER_STRUCT,
        N',{"field":"MODULES.DETAIL_TABLE","operator":"NE","value":"","nullSafe":"EMPTY","left":null,"right":null,"negate":null,"group":null,"subquery":null}', N'')
    WHERE ISNULL(FILTER_STRUCT, N'') LIKE N'%MODULES.DETAIL_TABLE%';
END

/* 断言：旧列已全部删除（defence in depth） */
IF COL_LENGTH(N'dbo.MODULES', N'DETAIL_TABLE') IS NOT NULL
    OR COL_LENGTH(N'dbo.MODULES', N'DETAIL_NO_FIELDS') IS NOT NULL
    OR COL_LENGTH(N'dbo.MODULES', N'DETAIL_NO_SAVE') IS NOT NULL
    OR COL_LENGTH(N'dbo.MODULES', N'NOT_BACK_FIELDS') IS NOT NULL
    OR COL_LENGTH(N'dbo.MODULES', N'DETAIL_IMPORT_ENABLED') IS NOT NULL
    THROW 51485, N'MODULES 旧明细列未清理干净。', 1;

PRINT N'== 481 多明细表模型 P4：MODULES 旧明细列与悬空元数据已清理 ==';

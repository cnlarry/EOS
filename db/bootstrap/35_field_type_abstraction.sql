-- ============================================================================
-- 建库种子收口：字段类型抽象化（与迁移 486 同一口径，幂等）
-- ----------------------------------------------------------------------------
-- 20_metadata.sql 沿用历史写法（F_TYPE 记物理类型名、NUMERIC_ROLE 记数值语义），
-- 本脚本在全部种子登记完成后统一归一为 14 个系统抽象类型、临时重建 NUMERIC_ROLE
-- 兼容推导列并建立 CK_FIELDS_TYPE；口径与迁移 486 完全相同，二者互不冲突。
-- 兼容列随后由迁移 492 删除（应用启动时自动执行），新库最终形态与存量库一致。
-- 依据 docs/decisions/ADR-049-字段类型抽象化.md。
--
-- 1) FIELDS.F_TYPE 从 SQL Server 物理类型名（nvarchar/decimal/datetime…）收敛为
--    14 个系统抽象类型：TEXT / LONG_TEXT / INTEGER / DECIMAL / AMOUNT / PRICE /
--    QTY / RATE / PERCENT / DATE / DATETIME / TIME / BOOLEAN / GUID。
--    - 有物理列时按 sys.columns 的物理类型映射（物理类型是权威：既有 F_TYPE=date
--      而物理列 datetime 的记录按物理列归 DATETIME）；
--    - 物理 decimal/numeric/float/real/money 且 NUMERIC_ROLE 属于五个语义族时
--      取该语义族（AMOUNT/PRICE/QTY/RATE/PERCENT），否则 DECIMAL；
--    - 字符列 max_length = -1 归 LONG_TEXT；
--    - 无物理列的虚拟字段：优先按 FIELD_RELATION(DISPLAY) 或 VIRTUAL_EXP 的
--      `表.列` 形态解析来源物理列类型，解析不到再按原 F_TYPE 映射（String/Integer/
--      空值/binary 等异常存量按映射表兜底）；
--    - SQL Server 默认不区分大小写（'decimal' 与 'DECIMAL' 判等），故先按
--      COLLATE Latin1_General_CS_AS 原样放行已是抽象代码的行，再按物理类型映射。
-- 2) NUMERIC_ROLE 由本脚本临时重建为兼容视图（五个语义族=类型名，其余 NULL），
--    供随后的迁移 492 核对一致后删除；读侧只认 F_TYPE（ADR-049 D5）。
-- 3) 增加 CK_FIELDS_TYPE 约束，只允许 14 个抽象代码。
-- 4) 已发布快照的字段类型段随之变化，把所有当前快照模块标脏（待重新发布）。
--
-- 幂等：二次执行转换 0 行、约束存在则跳过、已脏模块不重复标脏。
-- ============================================================================

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51486, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

BEGIN TRANSACTION;

IF OBJECT_ID(N'dbo.FIELDS', N'U') IS NULL
    THROW 51487, N'dbo.FIELDS 不存在，无法执行字段类型抽象化迁移。', 1;

IF OBJECT_ID('tempdb..#TYPE_MAP') IS NOT NULL DROP TABLE #TYPE_MAP;
CREATE TABLE #TYPE_MAP (
    T_ID NVARCHAR(100) NOT NULL,
    F_ID NVARCHAR(100) NOT NULL,
    NEW_TYPE NVARCHAR(20) NOT NULL,
    PRIMARY KEY (T_ID, F_ID)
);

DECLARE @abstract TABLE (CODE NVARCHAR(20) NOT NULL PRIMARY KEY);
INSERT INTO @abstract (CODE) VALUES
    (N'TEXT'), (N'LONG_TEXT'), (N'INTEGER'), (N'DECIMAL'), (N'AMOUNT'), (N'PRICE'),
    (N'QTY'), (N'RATE'), (N'PERCENT'), (N'DATE'), (N'DATETIME'), (N'TIME'),
    (N'BOOLEAN'), (N'GUID');

/* 1) 有物理列的字段：按物理类型 + 语义族映射 */
INSERT INTO #TYPE_MAP (T_ID, F_ID, NEW_TYPE)
SELECT f.T_ID, f.F_ID,
       CASE
           WHEN f.F_TYPE COLLATE Latin1_General_CS_AS IN (
                    N'TEXT', N'LONG_TEXT', N'INTEGER', N'DECIMAL', N'AMOUNT', N'PRICE',
                    N'QTY', N'RATE', N'PERCENT', N'DATE', N'DATETIME', N'TIME',
                    N'BOOLEAN', N'GUID')
                THEN UPPER(LTRIM(RTRIM(f.F_TYPE)))
           WHEN LOWER(pt.name) IN (N'nvarchar', N'varchar') AND c.max_length = -1
                THEN N'LONG_TEXT'
           WHEN LOWER(pt.name) IN (N'text', N'ntext')
                THEN N'LONG_TEXT'
           WHEN LOWER(pt.name) IN (N'nvarchar', N'varchar', N'nchar', N'char', N'sysname')
                THEN N'TEXT'
           WHEN LOWER(pt.name) IN (N'int', N'bigint', N'smallint', N'tinyint')
                THEN N'INTEGER'
           WHEN LOWER(pt.name) IN (N'decimal', N'numeric', N'float', N'real', N'money', N'smallmoney')
                THEN CASE
                         WHEN UPPER(LTRIM(RTRIM(ISNULL(f.NUMERIC_ROLE, N'')))) IN
                              (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
                              THEN UPPER(LTRIM(RTRIM(f.NUMERIC_ROLE)))
                         ELSE N'DECIMAL'
                     END
           WHEN LOWER(pt.name) = N'date' THEN N'DATE'
           WHEN LOWER(pt.name) IN (N'datetime', N'datetime2', N'smalldatetime', N'datetimeoffset')
                THEN N'DATETIME'
           WHEN LOWER(pt.name) = N'time' THEN N'TIME'
           WHEN LOWER(pt.name) = N'bit' THEN N'BOOLEAN'
           WHEN LOWER(pt.name) = N'uniqueidentifier' THEN N'GUID'
           ELSE N'TEXT'
       END
  FROM dbo.FIELDS f
  JOIN sys.objects o
    ON o.name = LTRIM(RTRIM(f.T_ID)) AND o.type IN ('U', 'V') AND o.schema_id = SCHEMA_ID(N'dbo')
  JOIN sys.columns c
    ON c.object_id = o.object_id AND c.name = LTRIM(RTRIM(f.F_ID))
  JOIN sys.types pt
    ON pt.user_type_id = c.user_type_id;

/* 2) 无物理列的字段（虚拟列/幽灵列）：按显示关系或表达式来源推断，再按原 F_TYPE 兜底 */
DECLARE @tId NVARCHAR(100), @fId NVARCHAR(100), @oldType NVARCHAR(100), @role NVARCHAR(16),
        @expr NVARCHAR(2000), @srcTable NVARCHAR(128), @srcCol NVARCHAR(128), @clean NVARCHAR(2000),
        @pt NVARCHAR(128), @maxLen INT, @oldLower NVARCHAR(100), @base NVARCHAR(20), @roleUpper NVARCHAR(16),
        @newType NVARCHAR(20);

DECLARE pending CURSOR LOCAL FAST_FORWARD FOR
    SELECT LTRIM(RTRIM(f.T_ID)), LTRIM(RTRIM(f.F_ID)), f.F_TYPE, f.NUMERIC_ROLE, f.VIRTUAL_EXP,
           (SELECT TOP 1 LTRIM(RTRIM(r.TO_TABLE)) FROM dbo.FIELD_RELATION r WITH (NOLOCK)
             WHERE r.RELATION_KIND = N'DISPLAY'
               AND LTRIM(RTRIM(r.FROM_TABLE)) = LTRIM(RTRIM(f.T_ID))
               AND LTRIM(RTRIM(r.FROM_COLUMN)) = LTRIM(RTRIM(f.F_ID))
             ORDER BY r.RELATION_ID),
           (SELECT TOP 1 LTRIM(RTRIM(r.TO_COLUMN)) FROM dbo.FIELD_RELATION r WITH (NOLOCK)
             WHERE r.RELATION_KIND = N'DISPLAY'
               AND LTRIM(RTRIM(r.FROM_TABLE)) = LTRIM(RTRIM(f.T_ID))
               AND LTRIM(RTRIM(r.FROM_COLUMN)) = LTRIM(RTRIM(f.F_ID))
             ORDER BY r.RELATION_ID)
      FROM dbo.FIELDS f
     WHERE NOT EXISTS (
               SELECT 1
                 FROM sys.objects o
                 JOIN sys.columns c ON c.object_id = o.object_id
                WHERE o.name = LTRIM(RTRIM(f.T_ID)) AND o.type IN ('U', 'V')
                  AND o.schema_id = SCHEMA_ID(N'dbo')
                  AND c.name = LTRIM(RTRIM(f.F_ID)));

OPEN pending;
FETCH NEXT FROM pending INTO @tId, @fId, @oldType, @role, @expr, @srcTable, @srcCol;
WHILE @@FETCH_STATUS = 0
BEGIN
    SET @newType = NULL;
    SET @oldLower = LOWER(LTRIM(RTRIM(ISNULL(@oldType, N''))));
    SET @roleUpper = UPPER(LTRIM(RTRIM(ISNULL(@role, N''))));

    -- 已是抽象代码（大小写完全一致）时原样保留
    IF EXISTS (SELECT 1 FROM @abstract WHERE CODE COLLATE Latin1_General_CS_AS = LTRIM(RTRIM(ISNULL(@oldType, N''))))
        SET @newType = UPPER(LTRIM(RTRIM(@oldType)));

    -- 来源表/列：优先显示关系，其次 VIRTUAL_EXP 的两段式 `表.列`
    IF @newType IS NULL
    BEGIN
        IF @srcTable IS NULL
        BEGIN
            SET @clean = LTRIM(RTRIM(ISNULL(@expr, N'')));
            IF @clean <> N''
               AND PATINDEX(N'%[^A-Za-z0-9_.\[\]]%', @clean) = 0
               AND LEN(@clean) - LEN(REPLACE(@clean, N'.', N'')) = 1
            BEGIN
                SET @clean = REPLACE(REPLACE(@clean, N'[', N''), N']', N'');
                SET @srcTable = PARSENAME(@clean, 2);
                SET @srcCol = PARSENAME(@clean, 1);
            END
        END

        SET @pt = NULL;
        IF @srcTable IS NOT NULL AND @srcCol IS NOT NULL
        BEGIN
            SELECT TOP 1 @pt = LOWER(TYPE_NAME(c.user_type_id)), @maxLen = c.max_length
              FROM sys.columns c
              JOIN sys.objects o ON o.object_id = c.object_id AND o.type IN ('U', 'V')
              JOIN sys.schemas s ON s.schema_id = o.schema_id AND s.name = N'dbo'
             WHERE o.name = @srcTable AND c.name = @srcCol;
        END

        IF @pt IS NOT NULL
        BEGIN
            SET @newType = CASE
                WHEN @pt IN (N'nvarchar', N'varchar') AND @maxLen = -1 THEN N'LONG_TEXT'
                WHEN @pt IN (N'text', N'ntext') THEN N'LONG_TEXT'
                WHEN @pt IN (N'nvarchar', N'varchar', N'nchar', N'char', N'sysname') THEN N'TEXT'
                WHEN @pt IN (N'int', N'bigint', N'smallint', N'tinyint') THEN N'INTEGER'
                WHEN @pt IN (N'decimal', N'numeric', N'float', N'real', N'money', N'smallmoney') THEN
                     CASE WHEN @roleUpper IN (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
                          THEN @roleUpper ELSE N'DECIMAL' END
                WHEN @pt = N'date' THEN N'DATE'
                WHEN @pt IN (N'datetime', N'datetime2', N'smalldatetime', N'datetimeoffset') THEN N'DATETIME'
                WHEN @pt = N'time' THEN N'TIME'
                WHEN @pt = N'bit' THEN N'BOOLEAN'
                WHEN @pt = N'uniqueidentifier' THEN N'GUID'
                ELSE N'TEXT'
            END;
        END
    END

    -- 回落到原 F_TYPE 映射（含历史伪类型 String/Integer 与异常空值）
    IF @newType IS NULL
    BEGIN
        SET @base = CASE @oldLower
            WHEN N'long_text' THEN N'LONG_TEXT'
            WHEN N'ntext' THEN N'LONG_TEXT'
            WHEN N'integer' THEN N'INTEGER'
            WHEN N'int' THEN N'INTEGER'
            WHEN N'bigint' THEN N'INTEGER'
            WHEN N'smallint' THEN N'INTEGER'
            WHEN N'tinyint' THEN N'INTEGER'
            WHEN N'numeric' THEN N'DECIMAL'
            WHEN N'float' THEN N'DECIMAL'
            WHEN N'real' THEN N'DECIMAL'
            WHEN N'double' THEN N'DECIMAL'
            WHEN N'money' THEN N'DECIMAL'
            WHEN N'smallmoney' THEN N'DECIMAL'
            WHEN N'decimal' THEN N'DECIMAL'
            WHEN N'amount' THEN N'AMOUNT'
            WHEN N'price' THEN N'PRICE'
            WHEN N'qty' THEN N'QTY'
            WHEN N'rate' THEN N'RATE'
            WHEN N'percent' THEN N'PERCENT'
            WHEN N'date' THEN N'DATE'
            WHEN N'datetime' THEN N'DATETIME'
            WHEN N'datetime2' THEN N'DATETIME'
            WHEN N'smalldatetime' THEN N'DATETIME'
            WHEN N'datetimeoffset' THEN N'DATETIME'
            WHEN N'time' THEN N'TIME'
            WHEN N'bit' THEN N'BOOLEAN'
            WHEN N'boolean' THEN N'BOOLEAN'
            WHEN N'uniqueidentifier' THEN N'GUID'
            WHEN N'guid' THEN N'GUID'
            WHEN N'string' THEN N'TEXT'
            ELSE N'TEXT'
        END;
        IF @base = N'DECIMAL' AND @roleUpper IN (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
            SET @base = @roleUpper;
        SET @newType = @base;
    END

    INSERT INTO #TYPE_MAP (T_ID, F_ID, NEW_TYPE) VALUES (@tId, @fId, @newType);
    FETCH NEXT FROM pending INTO @tId, @fId, @oldType, @role, @expr, @srcTable, @srcCol;
END
CLOSE pending;
DEALLOCATE pending;

/* 3) 写回 F_TYPE（只写真正变化的行；大小写敏感比较，避免二次执行重复改） */
UPDATE f
   SET f.F_TYPE = m.NEW_TYPE,
       f.MODIFIED_BY = N'migration-486',
       f.MODIFIED_TIME = SYSDATETIME()
  FROM dbo.FIELDS f
  JOIN #TYPE_MAP m ON f.T_ID = m.T_ID AND f.F_ID = m.F_ID
 WHERE f.F_TYPE IS NULL
    OR f.F_TYPE COLLATE Latin1_General_CS_AS <> m.NEW_TYPE COLLATE Latin1_General_CS_AS;

DECLARE @typeChanged INT = @@ROWCOUNT;
PRINT N'[486] 改写 F_TYPE：' + CONVERT(NVARCHAR(12), @typeChanged) + N' 行';

DROP TABLE #TYPE_MAP;

/* 4) 按抽象类型重建 NUMERIC_ROLE 兼容列（五个语义族=类型名，其余 NULL） */
UPDATE f
   SET f.NUMERIC_ROLE = CASE
           WHEN f.F_TYPE COLLATE Latin1_General_CS_AS IN
                (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
                THEN UPPER(LTRIM(RTRIM(f.F_TYPE)))
           ELSE NULL
       END
  FROM dbo.FIELDS f
 WHERE ISNULL(f.NUMERIC_ROLE, N'') COLLATE Latin1_General_CS_AS <>
       ISNULL(CASE
           WHEN f.F_TYPE COLLATE Latin1_General_CS_AS IN
                (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
                THEN UPPER(LTRIM(RTRIM(f.F_TYPE)))
           ELSE NULL
       END, N'') COLLATE Latin1_General_CS_AS;

PRINT N'[486] 重建 NUMERIC_ROLE 兼容列：' + CONVERT(NVARCHAR(12), @@ROWCOUNT) + N' 行';

/* 5) 收口断言 + CK_FIELDS_TYPE */
IF EXISTS (
    SELECT 1 FROM dbo.FIELDS
    WHERE F_TYPE IS NULL
       OR F_TYPE COLLATE Latin1_General_CS_AS NOT IN (
            N'TEXT', N'LONG_TEXT', N'INTEGER', N'DECIMAL', N'AMOUNT', N'PRICE',
            N'QTY', N'RATE', N'PERCENT', N'DATE', N'DATETIME', N'TIME',
            N'BOOLEAN', N'GUID'))
    THROW 51488, N'存在未落入 14 个抽象类型的 F_TYPE，迁移终止。', 1;

IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE parent_object_id = OBJECT_ID(N'dbo.FIELDS') AND name = N'CK_FIELDS_TYPE'
      AND ISNULL(definition, N'') NOT LIKE N'%Latin1_General_CS_AS%')
BEGIN
    ALTER TABLE dbo.FIELDS DROP CONSTRAINT CK_FIELDS_TYPE;
END

IF NOT EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE parent_object_id = OBJECT_ID(N'dbo.FIELDS') AND name = N'CK_FIELDS_TYPE')
BEGIN
    ALTER TABLE dbo.FIELDS WITH CHECK
        ADD CONSTRAINT CK_FIELDS_TYPE CHECK (
            F_TYPE COLLATE Latin1_General_CS_AS IN (
                N'TEXT', N'LONG_TEXT', N'INTEGER', N'DECIMAL', N'AMOUNT', N'PRICE',
                N'QTY', N'RATE', N'PERCENT', N'DATE', N'DATETIME', N'TIME',
                N'BOOLEAN', N'GUID'));
END

/* 6) 已发布快照的字段类型段整体变化：全部当前快照模块标脏，等待重新发布 */
MERGE dbo.WORKBENCH_MODULE_DIRTY AS D
USING (
    SELECT DISTINCT s.M_IDX
      FROM dbo.WORKBENCH_DEFINITION_SNAPSHOT s WITH (NOLOCK)
     WHERE s.IS_CURRENT = 1
) AS S
   ON D.M_IDX = S.M_IDX
WHEN MATCHED AND ISNULL(D.DIRTY_TAG, 0) = 0 THEN
    UPDATE SET D.DIRTY_TAG = 1, D.MODIFIED_BY = N'migration-486', D.MODIFIED_TIME = SYSDATETIME()
WHEN NOT MATCHED THEN
    INSERT (M_IDX, DIRTY_TAG, MODIFIED_BY, MODIFIED_TIME)
    VALUES (S.M_IDX, 1, N'migration-486', SYSDATETIME());

PRINT N'[486] 已标记待重新发布的模块：' + CONVERT(NVARCHAR(12), @@ROWCOUNT) + N' 个';

COMMIT TRANSACTION;

PRINT N'[486] 完成：F_TYPE 已收敛为系统抽象类型，NUMERIC_ROLE 为兼容推导列，CK_FIELDS_TYPE 已建立。';

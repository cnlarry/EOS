/*
    多明细表模型 P1：建 MODULE_DETAIL_TABLES 并回填存量单明细模块。
    - 一行 = 一张明细表；FOREIGN_KEY 存明细侧关联列清单（按主表主键顺序，';' 分隔；适配复合主键）。
    - 存量 179 个带明细模块回填一行：SORT_NO=10，TITLE 留空（回落表描述），
      模块级明细配置与明细导入开关复制到明细行。
    - 幂等：表已存在则跳过；回填仅补缺失的 (M_IDX, T_ID) 行。
*/

SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51480, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.MODULE_DETAIL_TABLES', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.MODULE_DETAIL_TABLES
    (
        M_IDX                 INT            NOT NULL,
        T_ID                  NVARCHAR(100)  NOT NULL,
        SORT_NO               INT            NOT NULL,
        TITLE                 NVARCHAR(100)  NULL,
        FOREIGN_KEY           NVARCHAR(500)  NOT NULL,
        DETAIL_NO_FIELDS      NVARCHAR(1000) NULL,
        DETAIL_NO_SAVE        BIT            NOT NULL CONSTRAINT DF_MODULE_DETAIL_TABLES_NO_SAVE DEFAULT (0),
        NOT_BACK_FIELDS       NVARCHAR(1000) NULL,
        DETAIL_IMPORT_ENABLED BIT            NOT NULL CONSTRAINT DF_MODULE_DETAIL_TABLES_IMPORT DEFAULT (0),
        MODIFIED_BY           NVARCHAR(50)   NULL,
        MODIFIED_TIME         DATETIME2(3)   NULL,
        CONSTRAINT PK_MODULE_DETAIL_TABLES PRIMARY KEY CLUSTERED (M_IDX, T_ID)
    );
    CREATE INDEX IX_MODULE_DETAIL_TABLES_TABLE ON dbo.MODULE_DETAIL_TABLES (T_ID);
END

;WITH MasterPk AS (
    SELECT m.M_IDX,
           LTRIM(RTRIM(m.DETAIL_TABLE)) AS T_ID,
           STRING_AGG(CONVERT(NVARCHAR(200), c.name), N';') WITHIN GROUP (ORDER BY ic.key_ordinal) AS FK_COLUMNS,
           COUNT(*) AS PK_COUNT
    FROM dbo.MODULES m
    JOIN sys.indexes i ON i.object_id = OBJECT_ID(N'dbo.' + LTRIM(RTRIM(m.MASTER_TABLE))) AND i.is_primary_key = 1
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE LTRIM(RTRIM(ISNULL(m.DETAIL_TABLE, N''))) <> N''
    GROUP BY m.M_IDX, LTRIM(RTRIM(m.DETAIL_TABLE))
)
INSERT INTO dbo.MODULE_DETAIL_TABLES
    (M_IDX, T_ID, SORT_NO, TITLE, FOREIGN_KEY, DETAIL_NO_FIELDS, DETAIL_NO_SAVE, NOT_BACK_FIELDS, DETAIL_IMPORT_ENABLED, MODIFIED_BY, MODIFIED_TIME)
SELECT mp.M_IDX, mp.T_ID, 10, NULL, mp.FK_COLUMNS,
       m.DETAIL_NO_FIELDS, ISNULL(m.DETAIL_NO_SAVE, 0), m.NOT_BACK_FIELDS, ISNULL(m.DETAIL_IMPORT_ENABLED, 0),
       N'migration-480', SYSDATETIME()
FROM MasterPk mp
JOIN dbo.MODULES m ON m.M_IDX = mp.M_IDX
WHERE mp.PK_COUNT > 0
  AND NOT EXISTS (
      SELECT 1 FROM dbo.MODULE_DETAIL_TABLES x WHERE x.M_IDX = mp.M_IDX AND x.T_ID = mp.T_ID
  );

/* 断言：所有带明细表的模块都已回填，且关联列数与主表主键列数一致 */
IF EXISTS (
    SELECT 1
    FROM dbo.MODULES m
    WHERE LTRIM(RTRIM(ISNULL(m.DETAIL_TABLE, N''))) <> N''
      AND NOT EXISTS (SELECT 1 FROM dbo.MODULE_DETAIL_TABLES x WHERE x.M_IDX = m.M_IDX AND x.T_ID = LTRIM(RTRIM(m.DETAIL_TABLE)))
)
    THROW 51481, N'存在带明细表但未回填 MODULE_DETAIL_TABLES 的模块。', 1;

IF EXISTS (
    SELECT 1
    FROM dbo.MODULE_DETAIL_TABLES x
    JOIN dbo.MODULES m ON m.M_IDX = x.M_IDX
    WHERE (SELECT COUNT(*) FROM STRING_SPLIT(x.FOREIGN_KEY, N';')) <>
          (SELECT COUNT(*) FROM sys.indexes i
           JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
           WHERE i.object_id = OBJECT_ID(N'dbo.' + LTRIM(RTRIM(m.MASTER_TABLE))) AND i.is_primary_key = 1)
)
    THROW 51482, N'MODULE_DETAIL_TABLES.FOREIGN_KEY 列数必须等于主表主键列数。', 1;

PRINT N'== 480 多明细表模型 P1：MODULE_DETAIL_TABLES 就绪并完成存量回填 ==';

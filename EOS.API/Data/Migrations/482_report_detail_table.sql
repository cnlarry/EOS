/*
    多明细表模型：报表按明细表绑定（REPORT.DETAIL_TABLE，可空 = 默认首张明细表）。
    同一模块可建多张报表，各自绑定不同明细表；报表读写侧校验该表属于归属模块的 MODULE_DETAIL_TABLES。
    幂等：列已存在即跳过。
*/
SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51486, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF OBJECT_ID(N'dbo.REPORT', N'U') IS NULL
    THROW 51487, N'dbo.REPORT 不存在。', 1;

IF COL_LENGTH(N'dbo.REPORT', N'DETAIL_TABLE') IS NULL
    ALTER TABLE dbo.REPORT ADD DETAIL_TABLE NVARCHAR(100) NULL;

IF COL_LENGTH(N'dbo.REPORT', N'DETAIL_TABLE') IS NULL
    THROW 51488, N'dbo.REPORT.DETAIL_TABLE 未建立。', 1;

PRINT N'== 482 报表明细表绑定列就绪 ==';

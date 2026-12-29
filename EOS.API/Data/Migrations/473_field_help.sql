/*
    字段帮助（FIELDS.F_HELP）：终端的录入帮助文本，由统一表单主表字段标签后的 "?" 渲染。
    与 F_REMARK（字段维护备注）语义分离：备注可能含实现说明，不进入运行态。

    幂等：列已存在即跳过。
*/

SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'EOS.ERP'
    THROW 51473, N'本脚本只能在 EOS.ERP 数据库内执行。', 1;

IF COL_LENGTH(N'dbo.FIELDS', N'F_HELP') IS NULL
BEGIN
    ALTER TABLE dbo.FIELDS ADD F_HELP NVARCHAR(1000) NULL;
END

IF COL_LENGTH(N'dbo.FIELDS', N'F_HELP') IS NULL
    THROW 51474, N'dbo.FIELDS.F_HELP 未建立，迁移中止。', 1;

PRINT N'== 473 字段帮助 FIELDS.F_HELP 已就绪 ==';

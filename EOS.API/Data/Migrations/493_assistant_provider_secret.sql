-- ============================================================================
-- EOS.ERP migration 493: 工作助手供应商密钥改为库内加密存储（ADR-050）
-- ----------------------------------------------------------------------------
--  1. 新增 dbo.ASSISTANT_PROVIDER_SECRET：与供应商 1:1，只存加密后的密文
--     （Data Protection 载荷）与加密口径标识；没有行 = 未录入密钥。
--     不存掩码/末四位，不登记 TABLES / FIELDS 元数据。
--  2. dbo.ASSISTANT_PROVIDER：
--       · 新增 API_KEY_REQUIRED，承接旧列 API_KEY_ENV_VAR 的语义
--         （旧列 NULL = 无凭据端点 ⇒ API_KEY_REQUIRED = 0，其余回填 1）；
--       · 删除 API_KEY_ENV_VAR 与 CK_ASSISTANT_PROVIDER_ENVVAR。
--  3. 本脚本不读进程环境变量，也不搬迁旧环境变量里的密钥值：升级后管理员在
--     「工作助手管理 → 模型与用量」为需要密钥的供应商各录一次。
--
--  幂等：建表/加列按"不存在才做"，删约束与删列按"存在才做"，可重复执行。
-- ============================================================================
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET ARITHABORT ON;

DECLARE @GuardMessage NVARCHAR(400) = N'本脚本只能在 EOS.ERP 数据库内执行，当前库为 ' + DB_NAME() + N'。';
IF DB_NAME() <> N'EOS.ERP'
    THROW 51710, @GuardMessage, 1;

IF OBJECT_ID(N'dbo.ASSISTANT_PROVIDER', N'U') IS NULL
    THROW 51711, N'表 dbo.ASSISTANT_PROVIDER 不存在，迁移中止（先跑迁移 292）。', 1;

BEGIN TRANSACTION;

/* ---------- 1. 供应商密钥密文表 ---------- */
IF OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ASSISTANT_PROVIDER_SECRET (
        [PROVIDER_ID]   INT            NOT NULL CONSTRAINT [PK_ASSISTANT_PROVIDER_SECRET] PRIMARY KEY,
        -- 加密口径：当前仅 DP1（ASP.NET Core Data Protection 第 1 版）；换原语时按行分派
        [SCHEME]        NVARCHAR(16)   NOT NULL CONSTRAINT [DF_ASSISTANT_PROVIDER_SECRET_SCHEME] DEFAULT (N'DP1'),
        -- Data Protection 载荷（内含密钥环密钥标识与完整性校验）；库里没有明文密钥
        [CIPHERTEXT]    VARBINARY(MAX) NOT NULL,
        [CREATED_BY]    NVARCHAR(100)  NOT NULL CONSTRAINT [DF_ASSISTANT_PROVIDER_SECRET_CREATED_BY] DEFAULT (N''),
        [CREATED_TIME]  DATETIME2(3)   NOT NULL CONSTRAINT [DF_ASSISTANT_PROVIDER_SECRET_CREATED] DEFAULT (SYSUTCDATETIME()),
        [MODIFIED_BY]   NVARCHAR(50)   NULL,
        [MODIFIED_TIME] DATETIME2(3)   NOT NULL CONSTRAINT [DF_ASSISTANT_PROVIDER_SECRET_MODIFIED] DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT [FK_ASSISTANT_PROVIDER_SECRET_PROVIDER] FOREIGN KEY ([PROVIDER_ID])
            REFERENCES dbo.ASSISTANT_PROVIDER ([PROVIDER_ID]) ON DELETE CASCADE,
        CONSTRAINT [CK_ASSISTANT_PROVIDER_SECRET_SCHEME] CHECK ([SCHEME] IN (N'DP1')),
        CONSTRAINT [CK_ASSISTANT_PROVIDER_SECRET_CIPHERTEXT] CHECK (DATALENGTH([CIPHERTEXT]) > 0)
    );
    PRINT N'== 新建表 dbo.ASSISTANT_PROVIDER_SECRET ==';
END
ELSE
    PRINT N'== 表 dbo.ASSISTANT_PROVIDER_SECRET 已存在，跳过 ==';

/* ---------- 2. 供应商表：API_KEY_REQUIRED 承接旧列语义 ---------- */
IF COL_LENGTH(N'dbo.ASSISTANT_PROVIDER', N'API_KEY_REQUIRED') IS NULL
BEGIN
    ALTER TABLE dbo.ASSISTANT_PROVIDER
        ADD [API_KEY_REQUIRED] BIT NOT NULL
            CONSTRAINT [DF_ASSISTANT_PROVIDER_KEY_REQUIRED] DEFAULT (1);
    PRINT N'== 新增列 dbo.ASSISTANT_PROVIDER.API_KEY_REQUIRED ==';
END
ELSE
    PRINT N'== 列 dbo.ASSISTANT_PROVIDER.API_KEY_REQUIRED 已存在，跳过 ==';

IF COL_LENGTH(N'dbo.ASSISTANT_PROVIDER', N'API_KEY_ENV_VAR') IS NOT NULL
BEGIN
    -- 旧列 NULL = 无凭据端点；走动态 SQL：本条语句引用的 API_KEY_REQUIRED 是本脚本刚加的列
    EXEC(N'UPDATE dbo.ASSISTANT_PROVIDER SET [API_KEY_REQUIRED] = 0 WHERE [API_KEY_ENV_VAR] IS NULL;');
    PRINT N'== 已按旧列回填 API_KEY_REQUIRED（旧列 NULL ⇒ 0）==';
END

/* ---------- 3. 删除旧列 API_KEY_ENV_VAR ---------- */
IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE name = N'CK_ASSISTANT_PROVIDER_ENVVAR'
             AND parent_object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER'))
BEGIN
    ALTER TABLE dbo.ASSISTANT_PROVIDER DROP CONSTRAINT [CK_ASSISTANT_PROVIDER_ENVVAR];
    PRINT N'== 已移除 CK_ASSISTANT_PROVIDER_ENVVAR ==';
END

IF COL_LENGTH(N'dbo.ASSISTANT_PROVIDER', N'API_KEY_ENV_VAR') IS NOT NULL
BEGIN
    ALTER TABLE dbo.ASSISTANT_PROVIDER DROP COLUMN [API_KEY_ENV_VAR];
    PRINT N'== 已删除列 dbo.ASSISTANT_PROVIDER.API_KEY_ENV_VAR ==';
END

/* ---------- 4. 收口断言 ---------- */
IF OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET', N'U') IS NULL
    THROW 51712, N'表 dbo.ASSISTANT_PROVIDER_SECRET 未就位，迁移中止。', 1;

IF COL_LENGTH(N'dbo.ASSISTANT_PROVIDER', N'API_KEY_ENV_VAR') IS NOT NULL
    THROW 51713, N'ASSISTANT_PROVIDER.API_KEY_ENV_VAR 仍在——密钥只以密文落库（ADR-050），迁移中止。', 1;

IF NOT EXISTS (SELECT 1 FROM sys.columns
               WHERE object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER')
                 AND name = N'API_KEY_REQUIRED' AND is_nullable = 0)
    THROW 51714, N'ASSISTANT_PROVIDER.API_KEY_REQUIRED 未就位或可为空，迁移中止。', 1;

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys
               WHERE name = N'FK_ASSISTANT_PROVIDER_SECRET_PROVIDER'
                 AND parent_object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET')
                 AND delete_referential_action = 1)
    THROW 51715, N'ASSISTANT_PROVIDER_SECRET 到供应商的外键（级联删除）未就位，迁移中止。', 1;

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints
               WHERE name = N'CK_ASSISTANT_PROVIDER_SECRET_CIPHERTEXT'
                 AND parent_object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET'))
    THROW 51716, N'密文非空检查约束 CK_ASSISTANT_PROVIDER_SECRET_CIPHERTEXT 未就位，迁移中止。', 1;

-- 密文列必须是 varbinary；新表只允许上表列出的列（不得出现明文密钥列）
IF NOT EXISTS (SELECT 1 FROM sys.columns c
               INNER JOIN sys.types t ON t.user_type_id = c.user_type_id
               WHERE c.object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET')
                 AND c.name = N'CIPHERTEXT' AND t.name = N'varbinary')
    THROW 51717, N'ASSISTANT_PROVIDER_SECRET.CIPHERTEXT 必须是 varbinary，迁移中止。', 1;

IF EXISTS (SELECT 1 FROM sys.columns
           WHERE object_id = OBJECT_ID(N'dbo.ASSISTANT_PROVIDER_SECRET')
             AND name NOT IN (N'PROVIDER_ID', N'SCHEME', N'CIPHERTEXT',
                              N'CREATED_BY', N'CREATED_TIME', N'MODIFIED_BY', N'MODIFIED_TIME'))
    THROW 51718, N'ASSISTANT_PROVIDER_SECRET 里出现了计划外的列——密钥表只允许密文列（ADR-050），迁移中止。', 1;

COMMIT TRANSACTION;

PRINT N'== 收口：供应商密钥改为库内加密存储（ASSISTANT_PROVIDER_SECRET），旧环境变量名列已退役 ==';

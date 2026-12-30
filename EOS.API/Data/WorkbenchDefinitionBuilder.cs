using EOS.API.Data.Forms;
using EOS.API.Data.Workbench;
using EOS.API.Models;
using EOS.API.Telemetry;
using Microsoft.Data.SqlClient;
using System.Data;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace EOS.API.Data;

/// <summary>
/// Builds workbench and unified-form definitions: resolves each user's field view from a
/// published snapshot baseline or live metadata and turns controlled metadata (FILTER, groups,
/// sorting, form buttons and tabs) into a runtime definition. Dynamic identifiers always come
/// from server-side whitelists and values are parameterized.
/// </summary>
public sealed class WorkbenchDefinitionBuilder(
    DbConnectionFactory connections,
    WorkbenchDefinitionProvider definitionProvider,
    IUnifiedFormCapabilitySource formCapability,
    ModuleBusinessConfigReader businessConfig,
    ILogger<WorkbenchDefinitionBuilder> logger)
{
    private static readonly Regex BrowseUrlPlaceholder = new(@"\{([^{}]*)\}", RegexOptions.Compiled);

    /// <summary>
    /// 过账引擎或保存管线要求、因此必须出现在明细表单里的列（与"必填"同款处理）：
    /// 位置档 3 的库别要求指明库位，管批次的料号（`MANAGE_BATCH=1` 或批次档 2）要求批号；
    /// 项次（`SERIAL_NO`）是明细行身份——保存管线靠它给新行编号、下游单据靠它引用行，
    /// 缺了它 INSERT 就会漏列。判据在引擎/保存管线侧，而这些列是否进表单取决于用户的
    /// 「选择列」配置——不补进表单，用户就会遇到「引擎要求填、界面没有格子」的死结。
    /// </summary>
    private static readonly HashSet<string> RuntimeRequiredDetailColumns =
        new(StringComparer.OrdinalIgnoreCase) { "LOCATION_NO", "BATCH_NO", "SERIAL_NO" };

    private SqlConnection CreateConnection()=>connections.Create();
    /// <summary>
    /// Whitelist validation for BROWSE_URL browse-link templates.
    /// Only in-site relative paths are allowed (starting with ~ and no external protocol), and every
    /// {placeholder} must be an authorized field of the same table (case-insensitive); otherwise null
    /// is returned and the browse link is not rendered.
    /// </summary>
    internal static string? SanitizeBrowseUrl(string? rawUrl, IReadOnlySet<string> allowedFields)
    {
        if (string.IsNullOrWhiteSpace(rawUrl)) return null;
        var url = rawUrl.Trim();
        if (!url.StartsWith("~/", StringComparison.Ordinal) || url.Contains("://")) return null;
        foreach (Match match in BrowseUrlPlaceholder.Matches(url))
        {
            var token = match.Groups[1].Value.Trim();
            if (token.Length == 0 || !WorkbenchSql.Identifier.IsMatch(token) || !allowedFields.Contains(token)) return null;
        }
        return url;
    }

    /// <summary>
    /// 运行时/发布共用的定义构建入口。默认（forPublish=false）运行时语义：已发布且未脏的
    /// 模块以快照基线为模块级事实源（未发布的元数据改动不参与执行），字段视图按用户实时重建。
    /// forPublish=true 时一律走元数据重建（<see cref="BuildFromMetadataAsync"/>），忽略基线——
    /// 发布/校验产出的是"当前代码 + 当前元数据"的定义，模块级字段（表/主键/业务规则/系统列/
    /// 明细必填口径/校验规则等）每次发布都重新推导，不再继承旧快照。
    /// </summary>
    public async Task<WorkbenchDefinition?> GetDefinitionAsync(int moduleId, string userId, string? execTag, bool canViewCost, bool canViewSecrecy, IReadOnlySet<string> deniedMasterFields, IReadOnlySet<string> deniedDetailFields, CancellationToken token, bool forPublish = false, bool orderByPhysicalColumns = false)
    {
        using var timing = DbTimingCollector.Instance.Measure();
        await using var connection = CreateConnection();
        await connection.OpenAsync(token);
        // 发布路径不读基线缓存：即使库里已无当前快照或批次首模块命中旧缓存，发布所得
        // 定义都从 MODULES/FIELDS/代码注册表重建，杜绝「删码后快照仍指向已删族名」。
        if (forPublish)
        {
            return await BuildFromMetadataAsync(connection, moduleId, userId, execTag, canViewCost, canViewSecrecy,
                deniedMasterFields, deniedDetailFields, version: null, token, orderByPhysicalColumns);
        }
        // 运行时的生效定义只有一个来源：最近一次发布的快照。未发布的元数据改动不参与执行
        // （「已保存未发布」只改变管理端状态），因此这里不再按脏标记回退实时元数据——
        // 回退会让快照内的效果引擎配置段丢失，使引擎静默退出而落到旧批核路径。
        if (definitionProvider.TryGetBaseline(moduleId, out var baseline, out var snapshotVersion))
        {
            var fromBaseline = await BuildFromBaselineAsync(connection, baseline, snapshotVersion, moduleId, userId, execTag,
                canViewCost, canViewSecrecy, deniedMasterFields, deniedDetailFields, token, orderByPhysicalColumns);
            logger.LogDebug("工作台定义（快照）module={ModuleId} version={Version}", moduleId, snapshotVersion);
            return fromBaseline;
        }
        var live = await BuildFromMetadataAsync(connection, moduleId, userId, execTag, canViewCost, canViewSecrecy,
            deniedMasterFields, deniedDetailFields, version: string.Empty, token, orderByPhysicalColumns);
        return live is null ? null : await AttachBusinessConfigAsync(live, moduleId, token);
    }

    /// <summary>
    /// 实时装配的定义没有快照可借，业务动作与校验规则要现读补上——否则效果链与校验目录
    /// 对这类模块是"配了但永不执行"（效果引擎的接管判据就是看 businessActions 有没有动作）。
    ///
    /// 读的是 <see cref="ModuleBusinessConfigReader"/> 而不是配置仓库：仓库依赖单据动作注册表，
    /// 注册表里的处理器又依赖本构建器，注入仓库会在启动期成环。
    ///
    /// 只有**不参与发布**的模块会走到这里（当前是定制承载页：`M_URL` 是精确路径，
    /// 230101 不提供发布入口，发布服务也会拒绝），它们的效果链由模块权限位决定、
    /// 与"保存"同级，不需要按钮级粒度，也不需要发布这一步。
    /// </summary>
    private async Task<WorkbenchDefinition> AttachBusinessConfigAsync(
        WorkbenchDefinition definition, int moduleId, CancellationToken token)
    {
        var config = await businessConfig.GetAsync(moduleId, token);
        if (config is null)
        {
            return definition;
        }
        return definition with
        {
            BusinessActions = JsonSerializer.SerializeToElement(config.Actions),
            ValidationRules = JsonSerializer.SerializeToElement(config.ValidationRules),
        };
    }

    /// <summary>
    /// Builds the per-user definition from a published snapshot baseline:
    /// module-level immutable metadata (tables/routes/keys/filters/forms/business rules) comes from
    /// the snapshot; per-user field views (permission filtering + column order), the FILTER
    /// whitelist and group expressions are resolved live per user.
    /// </summary>
    private async Task<WorkbenchDefinition> BuildFromBaselineAsync(
        SqlConnection connection,
        WorkbenchDefinition baseline,
        string version,
        int moduleId,
        string userId,
        string? execTag,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedMasterFields,
        IReadOnlySet<string> deniedDetailFields,
        CancellationToken token,
        bool orderByPhysicalColumns = false)
    {
        var master = baseline.MasterTable;
        var detail = baseline.DetailTable;
        // 能打开统一表单的模块（跨模块浏览链接只指向这些目标）：**每次装配现读**——
        // 它随模块声明 `UNIFIED_FORM_ENABLED` 变，不进快照（与 `APPROVE_ENABLED` 同口径），
        // 放在构造函数里缓存会让改完声明后链接目标仍停在进程启动时的那一份。
        var formOpenableModules = await formCapability.GetFormEnabledIdsAsync(token);
        var masterFields = await WorkbenchBrowseResolver.ResolveAsync(connection,
            await ReadFields(connection, userId, master, master, canViewCost, canViewSecrecy, deniedMasterFields, token, orderByPhysicalColumns, moduleId),
            master, formOpenableModules, token);
        var detailMetadata = baseline.DetailTables;
        if (detailMetadata is null || detailMetadata.Count == 0)
        {
            detailMetadata = (await ModuleDetailTableRepository.ReadAsync(connection, null, moduleId, token))
                .Select(item => new WorkbenchDetailTableDefinition(
                    item.ModuleId, item.TableId, item.SortNo, item.Title, item.ForeignKey, item.ForeignKeyColumns,
                    item.DetailNoFields, item.DetailNoSave, item.NotBackFields, item.DetailImportEnabled, item.DisplayTitle))
                .ToList();
        }
        var liveDetailTables = new List<WorkbenchDetailTableDefinition>(detailMetadata.Count);
        foreach (var table in detailMetadata)
        {
            var fields = await WorkbenchBrowseResolver.ResolveAsync(connection,
                await ReadFields(connection, userId, master, table.TableId, canViewCost, canViewSecrecy, deniedDetailFields, token, orderByPhysicalColumns, moduleId),
                table.TableId, formOpenableModules, token);
            liveDetailTables.Add(table with { Fields = fields });
        }
        var detailFields = liveDetailTables.Count > 0 ? liveDetailTables[0].Fields ?? [] : [];
        var groupExpressions = await ReadGroupExpressionsAsync(connection, moduleId, token);
        // 版式段是模块级事实，随快照冻结；历史快照没有该段时按当前配置补读（含默认推导）
        var formLayout = baseline.FormLayout ?? await FormLayoutReader.ReadAsync(
            connection, moduleId, master, detailMetadata.Select(table => table.TableId).ToList(), token);
        return baseline with
        {
            MasterFields = masterFields,
            DetailFields = detailFields,
            FormLayout = formLayout,
            DefaultSort = NormalizeSort(baseline.DefaultSort, master, masterFields),
            FilterFieldKeys = await ReadFilterFieldKeys(connection, master, canViewCost, canViewSecrecy, deniedMasterFields, token),
            UserId = userId.Trim(),
            ExecTag = string.IsNullOrWhiteSpace(execTag) ? "A" : execTag.Trim(),
            GroupExpressions = groupExpressions,
            DefinitionVersion = version,
            DetailTables = liveDetailTables,
        };
    }

    private async Task<WorkbenchDefinition?> BuildFromMetadataAsync(
        SqlConnection connection,
        int moduleId,
        string userId,
        string? execTag,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedMasterFields,
        IReadOnlySet<string> deniedDetailFields,
        string? version,
        CancellationToken token,
        bool orderByPhysicalColumns = false)
    {
        const string sql = "SELECT M_DESC,MASTER_TABLE,dt.T_ID AS DETAIL_TABLE,M_URL,SORT_FIELDS,ISNULL(dt.DETAIL_NO_SAVE,0) AS DETAIL_NO_SAVE,ISNULL(dt.DETAIL_NO_FIELDS,'') AS DETAIL_NO_FIELDS,FILTER,AUTO_APPROVE," +
                           // FORM_TABS / FORM_COLUMNS 已退役：**在原位返回 NULL 占位**，下游按位置取值不改，
                           // 等字段级配置彻底清理时再一并删掉这两段
                           "NULL AS FORM_TABS,NULL AS FORM_COLUMNS,IF_COPY,SEARCH_1,SEARCH_2," +
                           // 表单打开方式同样取在原位之后追加：新增列只影响末尾序号，既有取位不动。
                           // 路由只有 M_URL 一个字段（迁移 321 删掉了 NEW_URL / MODI_URL / HELP_URL）；
                           // 栅格列数不在这里——它是页签级事实（MODULE_FORM_TAB.LAYOUT_COLUMNS，迁移 319 起就只此一处）
                           // 能力位不在这条查询里取：它只经 IUnifiedFormCapabilitySource 读，
                           // 装配判据在下面按"有没有单据面"现问。
                           "FORM_OPEN_MODE,FORM_DIALOG_WIDTH,FORM_DIALOG_HEIGHT " +
                           "FROM dbo.MODULES WITH (NOLOCK) " +
                           "OUTER APPLY (SELECT TOP 1 d.* FROM dbo.MODULE_DETAIL_TABLES d WITH (NOLOCK) WHERE d.M_IDX=MODULES.M_IDX ORDER BY d.SORT_NO,d.T_ID) dt " +
                           "WHERE MODULES.M_IDX=@ModuleId";
        await using var command = new SqlCommand(sql, connection); command.Parameters.Add("@ModuleId", SqlDbType.Int).Value=moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token))
        {
            logger.LogDebug("工作台定义未找到 module={ModuleId}", moduleId);
            return null;
        }
        var title=reader.GetString(0).Trim(); var master=reader.IsDBNull(1)?"":reader.GetString(1).Trim();
        var detail=reader.IsDBNull(2)?null:reader.GetString(2).Trim(); if(detail is not null&&detail.Length==0)detail=null; var url=reader.IsDBNull(3)?"":reader.GetString(3);var defaultSort=reader.IsDBNull(4)?null:reader.GetString(4).Trim();
        var detailNoSave=!reader.IsDBNull(5)&&reader.GetBoolean(5);
        var detailNoFields=reader.IsDBNull(6)?"":reader.GetString(6).Trim();
        var moduleFilter=reader.IsDBNull(7)?"":reader.GetString(7).Trim();
        var autoApprove=!reader.IsDBNull(8)&&reader.GetBoolean(8);
        var formTabs = reader.IsDBNull(9) ? null : reader.GetString(9).Trim();
        var formColumns = reader.IsDBNull(10) ? (int?)null : (int)reader.GetByte(10);
        var ifCopy = !reader.IsDBNull(11) && reader.GetBoolean(11);
        var searchMaster = !reader.IsDBNull(12) && reader.GetBoolean(12);
        var searchDetail = !reader.IsDBNull(13) && reader.GetBoolean(13);
        // 表单呈现配置：打开方式非法/未配置一律回落本页签；宽高只在弹窗方式下带给前端
        var formOpenMode = FormOpenModes.Normalize(reader.IsDBNull(14) ? null : reader.GetString(14));
        var formDialogWidth = reader.IsDBNull(15) ? (int?)null : reader.GetInt32(15);
        var formDialogHeight = reader.IsDBNull(16) ? (int?)null : reader.GetInt32(16);
        await reader.CloseAsync();
        var detailTables = await ModuleDetailTableRepository.ReadAsync(connection, null, moduleId, token);
        // 分组表达式在 MODULES 之外（MODULE_GROUPS），与主表元数据同一次装配实时读取
        var groupExpressions = await ReadGroupExpressionsAsync(connection, moduleId, token);
        // 装配判据是「有没有单据面」，不是「形态是不是工作台」（ADR-039 D2）：
        //   · 工作台形态：总是装配——它是单据的默认承载面；
        //   · 定制页形态：仅当声明了 UNIFIED_FORM_ENABLED 才装配。1204 这类"界面自己画、
        //     写入仍走工作台管线"的模块需要定义；报表页、搜索中心不需要。
        //   · 目录形态：永远不装配。
        // 这样 NODE_KIND 只回答"菜单点进去打开谁"，能力位回答"有没有单据面"，两者不再互相绑死。
        //
        // 两类"装配不出来"要分开记：定制页与目录模块不装配是日常事实（定义装配会对每个可见
        // 模块问一次），按 Debug 记；只有"声明了工作台承载页却给不出可用的表标识符"才是元数据
        // 配置错误，按 Warning 记——否则每次打开一个定制页都会往运行日志里落一条 Warning，
        // 把真正的异常淹掉。
        var nodeKind = ModuleRouteValidator.ResolveKind(url, master);
        var declaresForm = nodeKind == ModuleNodeKind.Workbench
            || (nodeKind == ModuleNodeKind.CustomPage
                && (await formCapability.GetAsync(moduleId, token)).FormEnabled);
        if (!declaresForm)
        {
            logger.LogDebug("模块 {ModuleId} 不装配工作台定义 kind={Kind} url={Url} master={Master}",
                moduleId, nodeKind, url, master);
            return null;
        }
        if (!WorkbenchSql.Identifier.IsMatch(master) || (detail is not null && !WorkbenchSql.Identifier.IsMatch(detail)))
        {
            logger.LogWarning("模块 {ModuleId} 声明为工作台承载页但表标识符非法 url={Url} master={Master} detail={Detail}",
                moduleId, url, master, detail);
            return null;
        }
        // 新增/编辑能力**不在定义里推导**：它由模块声明（UNIFIED_FORM_ENABLED /
        // UNIFIED_FORM_EDIT_ENABLED）在 WorkbenchAccessPolicy.FoldRoutes 里按请求折叠
        // （迁移 321 删掉了那三个路由列；迁移 355 把能力从 appsettings 名单搬进 MODULES）。
        var formOpenableModules = await formCapability.GetFormEnabledIdsAsync(token);
        var masterFields=await WorkbenchBrowseResolver.ResolveAsync(connection,
            await ReadFields(connection,userId,master,master,canViewCost,canViewSecrecy,deniedMasterFields,token,orderByPhysicalColumns,moduleId),master,formOpenableModules,token);
        var masterPkOrder=await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection,null,master,token);
        // Business rule: a static mapping wins (it carries bill-number and offset-table config);
        // otherwise it is auto-registered from MODULES metadata.
        var businessRule=ModuleBusinessMap.Get(moduleId);
        if(businessRule is null)
        {
            // 是否自动编号只取决于 BILLKIND 里有没有该模块的单号规则，与模块是否登记
            // 保存后处理无关（此前靠"有没有保存后钩子"推断，于是校验搬到目录后仍要
            // 保留空壳钩子才能编号）。
            var hasAutoBillNo=await BillNoGenerator.HasAutoBillNoAsync(connection,null,moduleId,token);
            // 「目录承接」同样与遗留钩子无关：钩子字段（UPDATE_SP/AFTERSAVE_SP）已物理删除，
            // 但保存期行为必须照常装配，否则「行为已迁目录、又不自动编号」的模块会静默丢规则。
            var catalogPorted=CatalogAfterSaveMap.IsPorted(moduleId);
            if(hasAutoBillNo||catalogPorted)
            {
                string? billNoField=null;
                string? billTypeField=null;
                if(hasAutoBillNo&&masterPkOrder.Count>=2)
                {
                    billNoField=masterPkOrder.FirstOrDefault(column=>column.Contains("NO",StringComparison.OrdinalIgnoreCase));
                    if(billNoField is not null)
                        billTypeField=masterPkOrder.First(column=>!column.Equals(billNoField,StringComparison.OrdinalIgnoreCase));
                }
                businessRule=new(moduleId,
                    billNoField is not null,
                    billNoField,
                    billTypeField);
            }
        }
        var detailTableDefs = new List<WorkbenchDetailTableDefinition>(detailTables.Count);
        foreach (var meta in detailTables)
        {
            var fields = await WorkbenchBrowseResolver.ResolveAsync(connection,
                await ReadFields(connection,userId,master,meta.TableId,canViewCost,canViewSecrecy,deniedDetailFields,token,orderByPhysicalColumns,moduleId),
                meta.TableId,formOpenableModules,token);
            detailTableDefs.Add(new WorkbenchDetailTableDefinition(
                meta.ModuleId, meta.TableId, meta.SortNo, meta.Title, meta.ForeignKey, meta.ForeignKeyColumns,
                meta.DetailNoFields, meta.DetailNoSave, meta.NotBackFields, meta.DetailImportEnabled, meta.DisplayTitle, fields));
        }
        var detailFieldsForFirst = detailTableDefs.Count > 0 ? detailTableDefs[0].Fields ?? [] : [];
        WorkbenchDefinition definition=new(moduleId,title,master,detail,masterFields,detailFieldsForFirst,NormalizeSort(defaultSort,master,masterFields),
            // HasAdd/HasEdit 在这里恒为 false：它由模块声明在请求期折叠（见 WorkbenchAccessPolicy.FoldRoutes）。
            // 写成推导值会让"能不能写"多出一处可能与声明不一致的真源——迁移 355 之后只剩 MODULES 两列一处。
            false,false,detailNoSave,
            masterPkOrder,detailNoFields,
            await WorkflowEngine.HasFlowAsync(connection,moduleId,token),
            string.IsNullOrWhiteSpace(moduleFilter)?null:moduleFilter,
            await ReadFilterFieldKeys(connection,master,canViewCost,canViewSecrecy,deniedMasterFields,token),
            userId.Trim(),
            string.IsNullOrWhiteSpace(execTag)?"A":execTag.Trim(),
            businessRule,
            autoApprove,
            groupExpressions,
            string.IsNullOrWhiteSpace(formTabs) ? null : formTabs,
            formColumns,
            ifCopy,
            searchMaster,
            searchDetail,
            FormOpenMode: formOpenMode,
            FormDialogWidth: FormOpenModes.IsDialog(formOpenMode) ? formDialogWidth : null,
            FormDialogHeight: FormOpenModes.IsDialog(formOpenMode) ? formDialogHeight : null,
            DetailTables: detailTableDefs);
        logger.LogDebug("工作台定义 module={ModuleId} title={Title} master={Master} detail={Detail} masterFields={MasterFieldCount} detailFields={DetailFieldCount}",
            moduleId,title,master,detail,definition.MasterFields.Count,definition.DetailFields.Count);
        // 版式：有版式行即定制（该表字段集完全由版式决定），无行则按字段级配置推导默认版式；
        // 一行几列随页签（MODULE_FORM_TAB.LAYOUT_COLUMNS）
        var formLayout = await FormLayoutReader.ReadAsync(
            connection, moduleId, master, detailTables.Select(table => table.TableId).ToList(), token);
        return definition with { DefinitionVersion = version, FormLayout = formLayout };
    }


    /// <summary>
    /// Builds the unified form definition (entry field view filtered by the current user's rights).
    /// mode supports new/edit/view (validated by the controller); no high-risk expressions are
    /// evaluated here. Detail fields stay aligned with the DocumentWorkbench child-table columns:
    /// the column set and order come from the same workbench source (user SYS_USER_COLUMN, then
    /// SYS_DEFAULT_COLUMN, then FIELDS.IS_DEFAULT_FIELDS) so add pages and child tables share one column
    /// configuration.
    /// </summary>
    public async Task<FormDefinition?> GetFormDefinitionAsync(
        WorkbenchDefinition definition,
        string userId,
        string mode,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedMasterFields,
        IReadOnlySet<string> deniedDetailFields,
        IReadOnlySet<string> deniedNewMasterFields,
        IReadOnlySet<string> deniedNewDetailFields,
        IReadOnlySet<string> deniedModiMasterFields,
        IReadOnlySet<string> deniedModiDetailFields,
        CancellationToken token,
        bool canAddNew = false,
        bool canEdit = false,
        bool canDelete = false,
        bool canApprove = false,
        bool canDeapprove = false,
        bool canEndCase = false,
        bool canUnEndCase = false,
        bool canFileView = false,
        bool canFileUpda = false,
        bool canFileEdit = false,
        bool canFileDele = false,
        bool canSetup = false)
    {
        await using var connection=CreateConnection(); await connection.OpenAsync(token);
        var pkColumns=await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection,null,definition.MasterTable,token);
        // 主表也含虚拟列：它们是选择器回写出来的伴生显示列（客户名称/业务员/送货地址…），
        // 既有实现里就是表单上的独立只读控件；把它们排除掉，回写目标在表单上根本不存在，
        // 前端写进内存的值既不回显、又不提交，等于白选。
        var masterRows=await ReadFormFieldRows(connection,definition.MasterTable,definition.MasterTable,token,includeVirtual:true);
        var selectedFields=FormFieldSelector.Select(masterRows,mode,canViewCost,canViewSecrecy,deniedMasterFields,deniedNewMasterFields,deniedModiMasterFields);
        // 生命周期字段不是"录入字段"：浏览态从 masterFields 分流到 lifecycleFields，
        // 由前端渲染成工具栏状态徽标 + 主卡底部固定信息区；新增/编辑态 Select 已剔除，故为空。
        // 必须在施加版式**之前**分流：否则版式里的生命周期行会让业务字段的装箱位置按另一种字段集计算。
        var lifecycleFields=selectedFields.Where(field=>WorkflowStates.IsLifecycleColumn(field.Key)).ToList();
        IReadOnlyList<FormFieldDefinition> masterFields=selectedFields.Where(field=>!WorkflowStates.IsLifecycleColumn(field.Key)).ToList();
        // 主档编号（主表主键）在编辑态一律只读：它是记录对外的身份，改它会把单据/账务的引用改断。
        // 施加在版式之前——版式只排布，不回答"能不能改"。
        masterFields=FormFieldSelector.LockPrimaryKeysOnEdit(masterFields,mode);
        // 权限过滤（上一步）→ 版式裁剪字段集 → 版式排序与属性。未定制的表原样保留，
        // 故零配置模块的字段集与顺序与改造前逐字一致。
        masterFields=FormLayoutDerivation.ApplyMasterLayout(masterFields,definition.FormLayout);
        var detailTables = definition.DetailTables is { Count: > 0 } configuredDetailTables
            ? configuredDetailTables
            : definition.DetailTable is { Length: > 0 } legacyDetail
                ? [new WorkbenchDetailTableDefinition(definition.ModuleId, legacyDetail, 10, null,
                    string.Join(';', pkColumns), pkColumns, definition.DetailNoFields, definition.DetailNoSave,
                    null, false, legacyDetail, definition.DetailFields)]
                : [];
        var formDetailTables = new List<FormDetailTableDefinition>(detailTables.Count);
        var detailDfVerify = "";
        foreach (var detailTable in detailTables)
        {
            var workbenchDetail = detailTable.Fields
                ?? await ReadFields(connection,userId,definition.MasterTable,detailTable.TableId,canViewCost,canViewSecrecy,deniedDetailFields,token,false,definition.ModuleId);
            var detailRows=await ReadFormFieldRows(connection,definition.MasterTable,detailTable.TableId,token,includeVirtual:true);
            var rowsByKey=new Dictionary<string,FormFieldRow>(StringComparer.OrdinalIgnoreCase);
            foreach(var row in detailRows) rowsByKey.TryAdd(row.Key,row);
            var orderedRows=workbenchDetail
                .Where(field=>rowsByKey.ContainsKey(field.Key))
                .Select(field=>rowsByKey[field.Key])
                .ToList();
            var isFirstDetailTable=formDetailTables.Count==0;
            // 明细版式（已定制时）：按该表的版式行重排列序、剔除隐藏列（MODULE_FORM_LAYOUT.T_ID 即表名）。
            // 随后仍会补回必填与引擎必需的列（见下），故版式不可能把必填项挤出表单。
            var orderedKeys=orderedRows.Select(row=>row.Key).ToList();
            var layoutKeys=FormLayoutDerivation.ApplyDetailOrder(orderedKeys,definition.FormLayout,detailTable.TableId,isFirstDetailTable);
            if(!ReferenceEquals(layoutKeys,orderedKeys))
            {
                var byKey=new Dictionary<string,FormFieldRow>(StringComparer.OrdinalIgnoreCase);
                foreach(var row in orderedRows) byKey.TryAdd(row.Key,row);
                orderedRows=layoutKeys.Where(key=>byKey.ContainsKey(key)).Select(key=>byKey[key]).ToList();
            }
            // Required fields (IS_VERIFY=1) must stay in the form: the workbench column config only
            // controls the list view, not which fields can be entered; a missing required column in
            // the user/default config would make document creation fail.
            // 位置与批次同理（见 RuntimeRequiredDetailColumns）：引擎可能要求它们，而选择列未勾时
            // 表单里就没有格子可填，单据必然过账失败。
            var includedKeys=new HashSet<string>(orderedRows.Select(row=>row.Key),StringComparer.OrdinalIgnoreCase);
            foreach(var row in detailRows)
            {
                if(!includedKeys.Add(row.Key))continue;
                if(!row.IsRequired && !RuntimeRequiredDetailColumns.Contains(row.Key))continue;
                orderedRows.Add(row);
            }
            var tableDetailFields=FormFieldSelector.Select(orderedRows,mode,canViewCost,canViewSecrecy,deniedDetailFields,deniedNewDetailFields,deniedModiDetailFields);
            // 关联列（FOREIGN_KEY：明细侧承载主表主键值的列，如 ORDER_TYPE/ORDER_NO）由主表服务端带入，
            // 明细上只读且无需用户填写；以明细表元数据声明的关联列清单为准（而非隐式同名）。
            var fkColumns=detailTable.ForeignKeyColumns.Count==pkColumns.Count?detailTable.ForeignKeyColumns:pkColumns;
            if(tableDetailFields.Count>0)
            {
                tableDetailFields=tableDetailFields
                    .Select(field=>fkColumns.Any(column=>column.Equals(field.Key,StringComparison.OrdinalIgnoreCase))
                        || field.Key.Equals("SERIAL_NO",StringComparison.OrdinalIgnoreCase)
                        ? field with { IsReadonly=true, ServerFilled=true }
                        : field)
                    .ToList();
            }
            // Master-key join columns must stay in the detail form definition because they are supplied
            // by the master server-side. With detail fields sourced from the workbench column
            // config, hidden or non-default required key columns would otherwise be lost and
            // creation rejected by MASTER_KEY_NOT_IN_DETAIL. Missing keys are appended from the
            // full physical rows as read-only, server-filled columns, applying the same permission
            // filtering as the field selection.
            var deniedForMode = mode == "edit" ? deniedModiDetailFields : deniedNewDetailFields;
            var missingPk = new List<FormFieldDefinition>();
            foreach (var column in fkColumns)
            {
                if (tableDetailFields.Any(field => field.Key.Equals(column, StringComparison.OrdinalIgnoreCase))) continue;
                if (!rowsByKey.TryGetValue(column, out var pkRow)) continue;
                if (deniedDetailFields.Contains(column) || deniedForMode.Contains(column)) continue;
                missingPk.Add(new FormFieldDefinition(
                    pkRow.Key, pkRow.Label, pkRow.DataType, pkRow.DisplayLength, pkRow.DisplayFormat,
                    IsRequired: true, pkRow.VerifyIndex, pkRow.Regex, pkRow.DefaultValue,
                    IsReadonly: true, IsVisible: pkRow.IsVisible, OnlyChoose: false, ChooseMultiple: false, ChoosePage: null,
                    Choosers: [], IsPrimaryKey: true, IsAutoIncrement: pkRow.IsAutoIncrement, IsVirtual: pkRow.IsVirtual,
                    IsCost: pkRow.IsCost, IsSecrecy: pkRow.IsSecrecy, ServerFilled: true, pkRow.MaxLength,
                    Options: FormFieldSelector.ParseOptions(pkRow.Options), DisplayOnly: false,
                    Precision: pkRow.TypePrecision, Scale: pkRow.TypeScale, NumericRole: pkRow.NumericRole));
            }
            if (missingPk.Count > 0) tableDetailFields = tableDetailFields.Concat(missingPk).ToList();
            tableDetailFields = FormLayoutDerivation.ApplyDetailCellLayout(tableDetailFields, definition.FormLayout, detailTable.TableId, isFirstDetailTable);
            if (mode == "view") tableDetailFields = tableDetailFields.Select(field => field with { IsReadonly = true }).ToList();
            if (isFirstDetailTable)
            {
                detailDfVerify=(await WorkbenchSql.GetDfVerifyAsync(connection,null,detailTable.TableId,token))??"";
            }
            formDetailTables.Add(new FormDetailTableDefinition(
                detailTable.ModuleId, detailTable.TableId, detailTable.SortNo, detailTable.Title,
                detailTable.ForeignKey, fkColumns, detailTable.DetailNoFields, detailTable.DetailNoSave,
                detailTable.NotBackFields, detailTable.DetailImportEnabled, detailTable.DisplayTitle,
                tableDetailFields));
        }
        IReadOnlyList<FormFieldDefinition> detailFields = formDetailTables.Count > 0 ? formDetailTables[0].Fields : [];
        logger.LogDebug("表单定义 module={ModuleId} mode={Mode} master={MasterFieldCount} detail={DetailFieldCount}",
            definition.ModuleId,mode,masterFields.Count,detailFields.Count);
        // View mode: every field is read-only; save endpoints are unavailable in this mode.
        if(mode=="view")
        {
            masterFields=masterFields.Select(field=>field with { IsReadonly=true }).ToList();
        }
        // 页签只来自版式表（MODULE_FORM_TAB）；没有页签行时由前端兜底为常驻「默认」页签。
        // 一行几列也在这里：每个页签自带列数（历史快照缺值时两侧按 4 列兜底）
        var tabs = definition.FormLayout?.Tabs ?? [];
        var defaultValues = await BuildNewDefaultsAsync(connection,definition,masterFields,mode,token);
        // 无副作用批核能力与服务端分支同口径（WorkflowStates.IsStatelessApproveCapable），
        // 工具栏据此显隐批核/解批：有能力即显示，无能力即隐藏，不出现点后必败的死按钮。
        var hasStatelessApprove = WorkflowStates.IsStatelessApproveCapable(
            WorkflowStates.HasApproveEffects(definition),
            await WorkflowEngine.HasFlowAsync(connection, definition.ModuleId, token));
        // 批核/解批入口能力（工具栏显隐）：模块声明启用批核 / 自动批核 / 流程 / 批核效果链
        // 四者取并集，与发布门的 lifecycle_columns 检查共用同一判定——效果链接管批核的模块（无过程、无流程）
        // 同样要有入口，否则退役遗留过程后按钮会凭空消失。
        // ADR-035：第一维由"效果引擎接管"换成模块声明 `APPROVE_ENABLED`（现读，不进快照）。
        var hasApproveCapability = WorkflowStates.HasApproveCapability(
            await ReadApproveEnabledAsync(connection, definition.ModuleId, token),
            definition.AutoApprove,
            definition.HasWorkflow)
            || WorkflowStates.HasApproveEffects(definition);
        // 版式设计权：只影响前端是否渲染设计入口，服务端写端点仍独立鉴权
        var canFormDesign = (await FormDesignPermissionResolver.ResolveAsync(
            connection, userId, definition.ModuleId, token)).CanDesign;
        // 结案能力 = 主表有 `FINISHED` 物理列，与 `RunFinishCoreAsync` 的「该模块不支持结案操作」
        // 判据同源；不是当前用户的 `ENDCASE_TAG` 权限位（权限只决定按钮显不显示，能力决定状态/分组显不显示）。
        var hasFinishCapability = await WorkbenchSql.ColumnExistsAsync(
            connection, null, definition.MasterTable, "FINISHED", token);
        var detailImportEnabled = await ReadModuleFlagAsync(connection, definition.ModuleId, "DETAIL_IMPORT_ENABLED", token);
        return new FormDefinition(definition.ModuleId,definition.Title,definition.MasterTable,definition.DetailTable,
            definition.HasAdd,definition.HasEdit,mode,masterFields,detailFields,pkColumns,definition.DetailNoFields,detailDfVerify,
            tabs,defaultValues,definition.HasWorkflow,
            definition.IfCopy,definition.SearchMaster,definition.SearchDetail,
            canDelete,canApprove,canDeapprove,canEndCase,canUnEndCase,canFileView,canFileUpda,canFileEdit,canFileDele,
            canAddNew,canEdit,canSetup,hasStatelessApprove,hasApproveCapability,
            CanFormDesign: canFormDesign,
            OpenMode: FormOpenModes.Normalize(definition.FormOpenMode),
            DialogWidth: FormOpenModes.IsDialog(definition.FormOpenMode) ? definition.FormDialogWidth : null,
            DialogHeight: FormOpenModes.IsDialog(definition.FormOpenMode) ? definition.FormDialogHeight : null,
            LifecycleFields: lifecycleFields,
            HasFinishCapability: hasFinishCapability,
            DetailImportEnabled: detailImportEnabled,
            DetailTables: formDetailTables);
    }

    /// <summary>
    /// 读模块的批核入口声明（`MODULES.APPROVE_ENABLED`，ADR-035）。
    /// **不进快照**：它随模块行现读——与 `GroupExpressions` 同类（那条是保存即生效的配置，
    /// 这条是"要不要批核入口"的声明），故不会因为新增它而让已发布快照"内容变了"。
    /// </summary>
    private static async Task<bool> ReadModuleFlagAsync(SqlConnection connection, int moduleId, string column, CancellationToken token)
    {
        if (column is not ("APPROVE_ENABLED" or "DETAIL_IMPORT_ENABLED")) return false;
        var sql = $"SELECT ISNULL({column},0) FROM dbo.MODULES WITH (NOLOCK) WHERE M_IDX=@ModuleId;";
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        var value = await command.ExecuteScalarAsync(token);
        return value is not null && Convert.ToInt32(value) == 1;
    }

    private static async Task<bool> ReadApproveEnabledAsync(
        SqlConnection connection,
        int moduleId,
        CancellationToken token)
    {
        const string sql = "SELECT ISNULL(APPROVE_ENABLED,0) FROM dbo.MODULES WITH (NOLOCK) WHERE M_IDX=@ModuleId;";
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        var value = await command.ExecuteScalarAsync(token);
        return value is not null && Convert.ToInt32(value) == 1;
    }

    /// <summary>
    /// Default values for new mode:
    /// 1) auto bill-number modules get the default bill type plus the next generated number;
    /// 2) date fields (editable, not server-filled, no DFT_VALUE) default to today.
    /// Date fields carrying the 'D' sentinel are expanded here too: the client only applies
    /// metadata defaults verbatim, so a raw sentinel reaching it would be submitted as a plain
    /// value and rejected by the save pipeline as unparseable.
    /// Returned only for mode=new; values are generated server-side for display and re-validated
    /// by the save pipeline.
    /// </summary>
    private static async Task<IReadOnlyDictionary<string,string>> BuildNewDefaultsAsync(
        SqlConnection connection,
        WorkbenchDefinition definition,
        IReadOnlyList<FormFieldDefinition> masterFields,
        string mode,
        CancellationToken token)
    {
        var defaults = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        if (mode != "new") return defaults;

        if (definition.BusinessRule is { AutoBillNo: true, BillNoField: not null, BillTypeField: not null })
        {
            if (masterFields.Any(field => field.Key.Equals(definition.BusinessRule.BillTypeField,StringComparison.OrdinalIgnoreCase)))
            {
                var billCode = await BillNoGenerator.GetDefaultBillCodeAsync(connection,null,definition.ModuleId,token);
                if (billCode is not null) defaults[definition.BusinessRule.BillTypeField] = billCode;
            }
            if (masterFields.Any(field => field.Key.Equals(definition.BusinessRule.BillNoField,StringComparison.OrdinalIgnoreCase)))
            {
                var newNo = await BillNoGenerator.PeekAsync(connection,null,definition.ModuleId,token);
                if (newNo is not null) defaults[definition.BusinessRule.BillNoField] = newNo;
            }
        }

        var today = DateTime.Today.ToString("yyyy-MM-dd",CultureInfo.InvariantCulture);
        foreach (var field in masterFields)
        {
            if (field is not { IsVisible: true, IsReadonly: false, ServerFilled: false, IsVirtual: false, DisplayOnly: false }) continue;
            // 日期哨兵默认值（DFT_VALUE='D'）必须在这里就展开成实际日期：客户端只做"原样套用"，
            // 收到哨兵会把它当普通日期值提交，保存时被判"数值格式不正确"而整单被拒。
            if (RecordPayloadValidator.IsTodayDefault(field.DataType,field.DefaultValue))
            {
                defaults[field.Key] = today;
                continue;
            }
            if (string.IsNullOrEmpty(field.DefaultValue)
                && field.DataType.Contains("date",StringComparison.OrdinalIgnoreCase))
                defaults[field.Key] = today;
        }
        // 复合格主字段带默认值时，同格的从字段（名称类）必须一起出现，否则新增态只有一个代号。
        // 主字段的生效默认值有两条来源：本方法上面生成的值（单别/单号/日期），以及字段元数据的
        // DFT_VALUE（新增态由客户端本地套用，服务端不感知）。两条都要参与解析，否则带元数据
        // 默认值的主字段（如库别 CP）不会带出同格伴生名称。
        foreach (var field in masterFields)
        {
            if (field.CellRole != 1 || string.IsNullOrWhiteSpace(field.CellGroup)) continue;
            var defaultValue = defaults.TryGetValue(field.Key, out var generated)
                ? generated
                : MetadataDefaultValue(field);
            if (string.IsNullOrWhiteSpace(defaultValue)) continue;
            var source = field.Choosers.FirstOrDefault(item => item.Active && !string.IsNullOrWhiteSpace(item.Table));
            if (source is null) continue;
            var companions = masterFields
                .Where(item => item.CellRole == 2 && string.Equals(item.CellGroup, field.CellGroup, StringComparison.OrdinalIgnoreCase))
                .ToList();
            if (companions.Count == 0) continue;
            await FillChooserNameDefaultsAsync(connection, field, source, companions, defaultValue, defaults, token);
        }
        return defaults;
    }

    /// <summary>
    /// 字段元数据里的新增默认值（FIELDS.DFT_VALUE），按字段类型转换后返回。
    /// 不可转换的值（无参函数表达式、页面代码规则 token）一律视为"没有默认值"：
    /// 服务端不解析、也不拿它去查伴生显示值。
    /// 日期哨兵 'D' 同样转换不出来，但新增态的日期分支已把它展开成当天，
    /// 因此它在下发结果里只以实际日期出现，不会以哨兵形态交给客户端。
    /// </summary>
    private static string? MetadataDefaultValue(FormFieldDefinition field)
    {
        if (string.IsNullOrWhiteSpace(field.DefaultValue)) return null;
        return RecordPayloadValidator.TryConvert(field.DataType, field.DefaultValue, out var value)
            ? Convert.ToString(value, CultureInfo.InvariantCulture)
            : null;
    }

    /// <summary>
    /// Backfills new-mode default values: queries the chooser source table by the code-field
    /// default and fills companion name fields in the same cell group (physical columns only;
    /// virtual columns needing JOINs are handled by the chooser runtime). Any validation failure
    /// skips the backfill (fail-closed, never throws).
    /// </summary>
    private static async Task FillChooserNameDefaultsAsync(
        SqlConnection connection,
        FormFieldDefinition main,
        FieldChooserSource source,
        IReadOnlyList<FormFieldDefinition> companions,
        string value,
        Dictionary<string, string> defaults,
        CancellationToken token)
    {
        var table = source.Table!.Trim();
        if (!WorkbenchSql.Identifier.IsMatch(table) || !await WorkbenchSql.TableExistsAsync(connection, table, token))
            return;

        var mapping = ChooserReturnItems.Parse(source.ReturnMapping) ?? [];
        var keyColumn = mapping.FirstOrDefault(pair =>
            string.Equals(FormFieldSelector.NormalizeChooserTarget(pair.Target), main.Key, StringComparison.OrdinalIgnoreCase))?.Column;
        if (string.IsNullOrWhiteSpace(keyColumn)) keyColumn = main.Key;
        if (!WorkbenchSql.Identifier.IsMatch(keyColumn)) return;

        var selected = new List<(FormFieldDefinition Field, string Column)>();
        foreach (var companion in companions)
        {
            var column = mapping.FirstOrDefault(pair =>
                string.Equals(FormFieldSelector.NormalizeChooserTarget(pair.Target), companion.Key, StringComparison.OrdinalIgnoreCase))?.Column;
            if (string.IsNullOrWhiteSpace(column)) column = companion.Key;
            if (!WorkbenchSql.Identifier.IsMatch(column)) return;
            selected.Add((companion, column));
        }
        if (selected.Count == 0) return;

        var columns = selected.Select(item => item.Column).Append(keyColumn)
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (!await WorkbenchSql.ColumnsExistAsync(connection, table, columns, token)) return;

        var select = string.Join(",", columns.Select(column => $"[{column}]"));
        try
        {
            await using var command = new SqlCommand(
                $"SELECT TOP 1 {select} FROM dbo.[{table}] WITH (NOLOCK) WHERE [{keyColumn}]=@Value;", connection);
            command.Parameters.Add("@Value", SqlDbType.NVarChar, 256).Value = value;
            await using var reader = await command.ExecuteReaderAsync(token);
            if (!await reader.ReadAsync(token)) return;
            foreach (var (field, column) in selected)
            {
                var ordinal = reader.GetOrdinal(column);
                if (reader.IsDBNull(ordinal)) continue;
                defaults[field.Key] = Convert.ToString(reader.GetValue(ordinal), CultureInfo.InvariantCulture) ?? string.Empty;
            }
        }
        catch (Exception ex) when (ex is SqlException or InvalidOperationException)
        {
            // Optional display-only backfill: when the source query fails (schema drift, lock
            // waits), degrade to an empty backfill instead of failing the whole new-mode form
            // definition (fail-closed).
        }
    }

    /// <summary>
    /// 表单字段原始行。F_DESC 取字段中文名，但占位文本一律视为"没有名字"并回落字段代号：
    /// 空串之外还有两类字符串占位（'NULL'、'&nbsp;'——历史元数据补齐脚本把"无说明"写成了它们），
    /// 它们非空，只判空串的兜底拦不住，会原样显示到表单标签上。
    /// </summary>
    internal static async Task<IReadOnlyList<FormFieldRow>> ReadFormFieldRows(SqlConnection connection,string masterTable,string targetTable,CancellationToken token,bool includeVirtual=false)
    {
        const string sql="""
            SELECT LTRIM(RTRIM(f.F_ID)) AS F_ID,COALESCE(NULLIF(NULLIF(NULLIF(LTRIM(RTRIM(f.F_DESC)),''),'NULL'),'&nbsp;'),LTRIM(RTRIM(f.F_ID))) AS F_DESC,
                   COALESCE(NULLIF(LTRIM(RTRIM(f.F_TYPE)),''),'nvarchar') AS F_TYPE,COALESCE(f.DISPLAY_LENGTH,100) AS DISPLAY_LENGTH,
                   f.DISPLAY_FORMAT,CAST(COALESCE(f.IS_VERIFY,0) AS bit) AS IS_VERIFY,f.VERIFY_INDEX,f.REGEX,f.DFT_VALUE,
                   CAST(COALESCE(f.IS_READONLY,0) AS bit) AS IS_READONLY,CAST(COALESCE(f.IS_VISIBLE,1) AS bit) AS IS_VISIBLE,
                   CAST(COALESCE(f.ONLY_CHOOSE,0) AS bit) AS ONLY_CHOOSE,CAST(COALESCE(f.CHOOSE_MULTI,0) AS bit) AS CHOOSE_MULTI,
                   f.CHOOSE_PAGE,
                   CAST(COALESCE(f.IS_VIRTUAL,0) AS bit) AS IS_VIRTUAL,CAST(COALESCE(f.IS_COST,0) AS bit) AS IS_COST,
                   CAST(COALESCE(f.IS_SECRECY,0) AS bit) AS IS_SECRECY,CAST(COALESCE(f.IS_AUTOINC,0) AS bit) AS IS_AUTOINC,
                   CAST(COALESCE(f.CAN_COPY,1) AS bit) AS CAN_COPY,
                   d.F_IDX,CAST(CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS bit) AS IS_PK,
                    CASE WHEN col.COLUMN_NAME IS NULL THEN NULL
                         WHEN col.CHARACTER_LENGTH_FLAG = 0 THEN NULL
                         WHEN col.MAX_LENGTH = -1 THEN NULL
                         WHEN col.CHARACTER_LENGTH_FLAG = 2 THEN col.MAX_LENGTH / 2
                         ELSE col.MAX_LENGTH END AS MAX_LENGTH,
                   f.FORM_OPTIONS AS FORM_OPTIONS,
                   f.F_HELP AS F_HELP,f.PLACEHOLDER AS PLACEHOLDER,f.MIN_VALUE AS MIN_VALUE,f.MAX_VALUE AS MAX_VALUE,
                   f.VERIFY_MESSAGE AS VERIFY_MESSAGE,f.REGEX_MESSAGE AS REGEX_MESSAGE,
                   col.TYPE_PRECISION AS TYPE_PRECISION,col.TYPE_SCALE AS TYPE_SCALE,
                   LTRIM(RTRIM(ISNULL(f.NUMERIC_ROLE,''))) AS NUMERIC_ROLE,
                   CAST(CASE WHEN col.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS bit) AS IS_PHYSICAL
            FROM dbo.FIELDS f WITH (NOLOCK)
            LEFT JOIN (SELECT T_ID,T_ID_R,LTRIM(RTRIM(F_ID)) AS F_ID,MIN(F_IDX) AS F_IDX
                       FROM dbo.SYS_DEFAULT_COLUMN WITH (NOLOCK)
                       GROUP BY T_ID,T_ID_R,LTRIM(RTRIM(F_ID))) d
              ON d.T_ID=@MasterTable AND d.T_ID_R=@TargetTable AND d.F_ID=LTRIM(RTRIM(f.F_ID))
            /* 精度/小数位必须取 c.precision / c.scale（**列**的实际声明），
               不能取 t.precision / t.scale —— sys.types 里那个是**类型自身**的上限：
               内置 decimal 恒为 (38,38)，取它就等于告诉前端"每一列都是 decimal(38,38)"，
               于是 RecordPayloadValidator 的 decimal.Round(value, 38) 直接抛
               ArgumentOutOfRangeException（只接受 0–28），所有金额/数量字段一保存就 400。
               t 只用来判字符类长度语义（user_type_id）。 */
            LEFT JOIN (SELECT c.name AS COLUMN_NAME,c.max_length AS MAX_LENGTH,CAST(c.precision AS int) AS TYPE_PRECISION,CAST(c.scale AS int) AS TYPE_SCALE,
                        CASE WHEN t.user_type_id IN (231,239) THEN 2
                             WHEN t.user_type_id IN (167,175,35,99) THEN 1
                             ELSE 0 END AS CHARACTER_LENGTH_FLAG
                       FROM sys.columns c
                       JOIN sys.objects o ON c.object_id=o.object_id AND o.type IN ('U','V')
                       JOIN sys.schemas s ON o.schema_id=s.schema_id
                       JOIN sys.types t ON c.user_type_id=t.user_type_id
                       WHERE s.name=N'dbo' AND o.name=@TargetTable) col
              ON col.COLUMN_NAME=f.F_ID
            LEFT JOIN (SELECT c.name AS COLUMN_NAME
                       FROM sys.indexes i
                       JOIN sys.index_columns ic ON i.object_id=ic.object_id AND i.index_id=ic.index_id
                       JOIN sys.columns c ON ic.object_id=c.object_id AND ic.column_id=c.column_id
                       JOIN sys.tables t2 ON i.object_id=t2.object_id
                       JOIN sys.schemas s2 ON t2.schema_id=s2.schema_id
                       WHERE s2.name=N'dbo' AND t2.name=@TargetTable AND i.is_primary_key=1) pk
              ON pk.COLUMN_NAME=f.F_ID
            WHERE f.T_ID=@TargetTable
              AND (COALESCE(f.IS_VIRTUAL,0)=@IncludeVirtual OR col.COLUMN_NAME IS NOT NULL)
            ORDER BY COALESCE(d.F_IDX,COALESCE(f.VERIFY_INDEX,999)),f.F_ID;
            """;
        await using var command=new SqlCommand(sql,connection);
        command.Parameters.Add("@MasterTable",SqlDbType.VarChar,100).Value=masterTable;
        command.Parameters.Add("@TargetTable",SqlDbType.VarChar,100).Value=targetTable;
        command.Parameters.Add("@IncludeVirtual",SqlDbType.Bit).Value=includeVirtual;
        // Chooser data sources read from FIELD_DATASOURCE (aggregated by field), not embedded in FIELDS columns
        var choosersByField = await ReadChoosersByFieldAsync(connection, targetTable, token);
        await using var reader=await command.ExecuteReaderAsync(token);
        var rows=new List<FormFieldRow>();
        while(await reader.ReadAsync(token))
        {
            var row=ReadFormFieldRow(reader);
            rows.Add(choosersByField.TryGetValue(row.Key, out var choosers) && choosers.Count>0
                ? row with { Choosers = choosers }
                : row);
        }
        return rows;
    }

    private static FormFieldRow ReadFormFieldRow(SqlDataReader reader)
        => new(
            reader.GetString(reader.GetOrdinal("F_ID")).Trim(),
            reader.GetString(reader.GetOrdinal("F_DESC")).Trim(),
            reader.GetString(reader.GetOrdinal("F_TYPE")).Trim(),
            reader.GetInt32(reader.GetOrdinal("DISPLAY_LENGTH")),
            reader.GetNullableString("DISPLAY_FORMAT"),
            reader.GetBoolean(reader.GetOrdinal("IS_VERIFY")),
            reader.GetNullableInt32("VERIFY_INDEX"),
            reader.GetNullableString("REGEX"),
            reader.GetNullableString("DFT_VALUE"),
            reader.GetBoolean(reader.GetOrdinal("IS_READONLY")),
            reader.GetBoolean(reader.GetOrdinal("IS_VISIBLE")),
            reader.GetBoolean(reader.GetOrdinal("ONLY_CHOOSE")),
            reader.GetBoolean(reader.GetOrdinal("CHOOSE_MULTI")),
            reader.GetNullableString("CHOOSE_PAGE"),
            [],
            reader.GetBoolean(reader.GetOrdinal("IS_VIRTUAL")),
            reader.GetBoolean(reader.GetOrdinal("IS_COST")),
            reader.GetBoolean(reader.GetOrdinal("IS_SECRECY")),
            reader.GetBoolean(reader.GetOrdinal("IS_AUTOINC")),
            reader.GetBoolean(reader.GetOrdinal("CAN_COPY")),
            reader.GetBoolean(reader.GetOrdinal("IS_PK")),
            reader.GetNullableInt32("MAX_LENGTH"),
            reader.GetNullableString("FORM_OPTIONS"),
            reader.GetBoolean(reader.GetOrdinal("IS_PHYSICAL")),
            reader.GetNullableInt32("TYPE_PRECISION"),
            reader.GetNullableInt32("TYPE_SCALE"),
            reader.GetNullableString("NUMERIC_ROLE"),
            reader.GetNullableString("F_HELP"),
            reader.GetNullableString("PLACEHOLDER"),
            reader.GetNullableString("MIN_VALUE"),
            reader.GetNullableString("MAX_VALUE"),
            reader.GetNullableString("VERIFY_MESSAGE"),
            reader.GetNullableString("REGEX_MESSAGE"));

    /// <summary>Reads chooser data sources for all fields of the target table (FIELD_DATASOURCE, ordered by SERIAL_NO).</summary>
    private static async Task<Dictionary<string, IReadOnlyList<FormChooserRow>>> ReadChoosersByFieldAsync(
        SqlConnection connection,
        string targetTable,
        CancellationToken token)
    {
        const string sql = """
            SELECT LTRIM(RTRIM(c.F_ID)) AS F_ID,c.SERIAL_NO,CAST(COALESCE(c.ACTIVE_TAG,0) AS bit) AS ACTIVE_TAG,
                   LTRIM(RTRIM(ISNULL(c.SOURCE_T_ID,''))) AS SOURCE_T_ID,
                   LTRIM(RTRIM(ISNULL(c.SOURCE_DESC,''))) AS SOURCE_DESC,c.SOURCE_M_IDX,
                   c.RETURN_ITEMS,c.FILTER_STRUCT
            FROM dbo.FIELD_DATASOURCE c WITH (NOLOCK)
            WHERE c.T_ID=@TargetTable
            ORDER BY c.SERIAL_NO;
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@TargetTable", SqlDbType.VarChar, 100).Value = targetTable;
        await using var reader = await command.ExecuteReaderAsync(token);
        var result = new Dictionary<string, IReadOnlyList<FormChooserRow>>(StringComparer.OrdinalIgnoreCase);
        while (await reader.ReadAsync(token))
        {
            var field = reader.GetString(0).Trim();
            var table = reader.GetString(3).Trim();
            if (table.Length == 0)
            {
                continue;
            }
            var row = new FormChooserRow(
                reader.GetBoolean(reader.GetOrdinal("ACTIVE_TAG")),
                table,
                reader.GetString(4),
                reader.IsDBNull(reader.GetOrdinal("SOURCE_M_IDX")) ? null : reader.GetInt32(reader.GetOrdinal("SOURCE_M_IDX")),
                reader.IsDBNull(reader.GetOrdinal("RETURN_ITEMS")) ? null : reader.GetString(reader.GetOrdinal("RETURN_ITEMS")),
                reader.IsDBNull(reader.GetOrdinal("FILTER_STRUCT")) ? null : reader.GetString(reader.GetOrdinal("FILTER_STRUCT")),
                reader.GetInt32(reader.GetOrdinal("SERIAL_NO")),
                ChooserRepository.PreferredSourceKey(table));
            if (!result.TryGetValue(field, out var list))
            {
                list = new List<FormChooserRow>();
                result[field] = list;
            }
            ((List<FormChooserRow>)list).Add(row);
        }
        return result;
    }

    /// <summary>
    /// Parses the baseline tab definition string (e.g. '1=Basic;2=Other'); invalid items are skipped and
    /// tabs sort by number. 该列已退役（页签归 MODULE_FORM_TAB），此处保留以解析原位占位值（恒空）。
    /// </summary>
    internal static IReadOnlyList<FormTabDefinition> ParseFormTabs(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return [];
        var tabs = new List<FormTabDefinition>();
        foreach (var part in raw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            if (!int.TryParse(part[..eq].Trim(), out var no)) continue;
            var title = part[(eq + 1)..].Trim();
            if (title.Length == 0) continue;
            tabs.Add(new FormTabDefinition(no, title));
        }
        return tabs.OrderBy(tab => tab.No).ToList();
    }

    /// <summary>
    /// Field whitelist for MODULES.FILTER / DATA_FILTER: all physically existing non-virtual master
    /// fields, including hidden ones (filter expressions may reference hidden fields, so limiting
    /// to visible fields would reject whole modules). Filtering is server-side row scoping
    /// independent of the user's column selection, so columns absent from the user config may still
    /// be used for filtering. Denied, cost and secrecy fields remain restricted.
    /// </summary>
    private static async Task<IReadOnlySet<string>> ReadFilterFieldKeys(SqlConnection connection,string targetTable,bool canViewCost,bool canViewSecrecy,IReadOnlySet<string> deniedFields,CancellationToken token)
    {
        const string sql="""
            SELECT LTRIM(RTRIM(f.F_ID)),CAST(COALESCE(f.IS_COST,0) AS bit),CAST(COALESCE(f.IS_SECRECY,0) AS bit)
            FROM dbo.FIELDS f WITH (NOLOCK)
            WHERE f.T_ID=@TargetTable AND COALESCE(f.IS_VIRTUAL,0)=0
              AND EXISTS (SELECT 1 FROM sys.columns c
                          JOIN sys.objects o ON c.object_id=o.object_id AND o.type IN ('U','V')
                          JOIN sys.schemas s ON o.schema_id=s.schema_id
                          WHERE s.name=N'dbo' AND o.name=@TargetTable AND c.name=f.F_ID)
            ORDER BY f.F_ID;
            """;
        await using var command=new SqlCommand(sql,connection);command.Parameters.Add("@TargetTable",SqlDbType.NVarChar,100).Value=targetTable;
        await using var reader=await command.ExecuteReaderAsync(token);
        var result=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while(await reader.ReadAsync(token))
        {
            var key=reader.GetString(0).Trim();
            if(WorkbenchSql.Identifier.IsMatch(key)&&!deniedFields.Contains(key)&&(canViewCost||!reader.GetBoolean(1))&&(canViewSecrecy||!reader.GetBoolean(2)))
                result.Add(key);
        }
        return result;
    }

    /// <summary>
    /// 读模块的分组表达式（MODULE_GROUPS，按 GROUP_ID 索引）。
    /// 分组是"保存即生效"的配置，**不进快照**（WorkbenchDefinition.GroupExpressions 带 [JsonIgnore]），
    /// 故每次装配定义都实时读一次，管理员在 230102 改完立刻生效、不需要重新发布。
    /// </summary>
    private static async Task<IReadOnlyDictionary<int, string>> ReadGroupExpressionsAsync(
        SqlConnection connection, int moduleId, CancellationToken token)
    {
        const string sql = """
            SELECT GROUP_ID,GROUP_EXP FROM dbo.MODULE_GROUPS WITH (NOLOCK)
            WHERE M_IDX=@ModuleId ORDER BY SORT_IDX,GROUP_ID;
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        await using var reader = await command.ExecuteReaderAsync(token);
        var expressions = new Dictionary<int, string>();
        while (await reader.ReadAsync(token))
        {
            var expression = reader.IsDBNull(1) ? string.Empty : reader.GetString(1).Trim();
            if (expression.Length == 0) continue;
            expressions[reader.GetInt32(0)] = expression;
        }
        return expressions;
    }

    /// <summary>
    /// 读取用户可见列（显示列）：列集合与顺序完全由「选择列」配置决定——有用户配置（SYS_USER_COLUMN）
    /// 时取其列与 F_IDX 顺序，否则取系统默认列（FIELDS.IS_DEFAULT_FIELDS）按 VERIFY_INDEX 排序。
    /// 列宽同理按个人层：有个人值（SYS_USER_COLUMN.F_WIDTH，与"选择列"同一批行）取其值，否则回落字段元数据的 DISPLAY_LENGTH
    /// （后者是所有用户的默认值，由字段设置面维护）。
    /// 主键列不在此处补入：用户未勾选的主键列只用于行标识/子表关联，由查询层单独并入投影，
    /// 不参与渲染（行键与显示列元数据分离）。
    /// </summary>
    private static async Task<IReadOnlyList<WorkbenchField>> ReadFields(SqlConnection connection,string userId,string masterTable,string targetTable,bool canViewCost,bool canViewSecrecy,IReadOnlySet<string> deniedFields,CancellationToken token,bool orderByPhysicalColumns=false,int moduleId=0)
    {
        const string sql="""
            WITH UserFields AS (
              SELECT LTRIM(RTRIM(F_ID)) F_ID,F_IDX,F_WIDTH FROM dbo.SYS_USER_COLUMN WITH (NOLOCK)
              WHERE USER_ID=@UserId AND T_ID=@MasterTable AND T_ID_R=@TargetTable
            ), HasConfig AS (SELECT CASE WHEN EXISTS(SELECT 1 FROM UserFields) THEN 1 ELSE 0 END Value)
            SELECT f.F_ID,COALESCE(NULLIF(NULLIF(NULLIF(LTRIM(RTRIM(f.F_DESC)),''),'NULL'),'&nbsp;'),LTRIM(RTRIM(f.F_ID))),COALESCE(f.F_TYPE,'nvarchar'),
                   COALESCE(u.F_WIDTH,f.DISPLAY_LENGTH,100),NULLIF(LTRIM(RTRIM(f.ITEM_ALIGN)),''),CAST(CASE WHEN EXISTS(SELECT 1 FROM sys.indexes i2 JOIN sys.index_columns ic2 ON i2.object_id=ic2.object_id AND i2.index_id=ic2.index_id JOIN sys.columns c2 ON ic2.object_id=c2.object_id AND ic2.column_id=c2.column_id JOIN sys.tables t3 ON i2.object_id=t3.object_id JOIN sys.schemas s3 ON t3.schema_id=s3.schema_id WHERE s3.name=N'dbo' AND t3.name=@TargetTable AND i2.is_primary_key=1 AND c2.name=f.F_ID) THEN 1 ELSE 0 END AS bit),CAST(COALESCE(f.IS_QUERY,1) AS bit),CAST(COALESCE(f.IS_COST,0) AS bit),CAST(COALESCE(f.IS_SECRECY,0) AS bit),COALESCE(NULLIF(f.HEADER_ALIGN,''),'center'),f.DISPLAY_FORMAT,f.BROWSE_URL,f.BROWSE_M_IDX,CAST(COALESCE(f.IS_VIRTUAL,0) AS bit),f.VIRTUAL_EXP,f.CONVERT_FUNCTION,
                   l.CELL_GROUP,CAST(ISNULL(l.CELL_ROLE,0) AS int),l.CELL_TITLE
            FROM dbo.FIELDS f WITH (NOLOCK) CROSS JOIN HasConfig h LEFT JOIN UserFields u ON u.F_ID=f.F_ID
            LEFT JOIN (SELECT LTRIM(RTRIM(F_ID)) AS F_ID,LTRIM(RTRIM(ISNULL(CELL_GROUP,''))) AS CELL_GROUP,CELL_ROLE,LTRIM(RTRIM(ISNULL(CELL_TITLE,''))) AS CELL_TITLE
                       FROM dbo.MODULE_FORM_LAYOUT WITH (NOLOCK)
                       WHERE M_IDX=@ModuleId AND LTRIM(RTRIM(T_ID))=@TargetTable) l ON l.F_ID=LTRIM(RTRIM(f.F_ID))
            LEFT JOIN sys.objects po ON po.name=@TargetTable AND po.type IN ('U','V')
                 AND po.schema_id=SCHEMA_ID(N'dbo')
            LEFT JOIN sys.columns pc ON pc.object_id=po.object_id AND pc.name=f.F_ID
            WHERE f.T_ID=@TargetTable AND COALESCE(f.IS_VISIBLE,1)=1
              AND (COALESCE(f.IS_VIRTUAL,0)=1 OR EXISTS (SELECT 1 FROM sys.columns c
                          JOIN sys.objects o ON c.object_id=o.object_id AND o.type IN ('U','V')
                          JOIN sys.schemas s ON o.schema_id=s.schema_id
                          WHERE s.name=N'dbo' AND o.name=@TargetTable AND c.name=f.F_ID))
              -- 明细/主表字段集保持不变（用户列选择或默认列），只在知识型读取时改**顺序**：
              -- 按物理列序排等于建表时的业务阅读序（项次→料号→数量→单价→金额）。
              -- 按个人列序（本账号是字母序）排会把料号/数量排到"每行前 8 列"之外，
              -- 模型于是答"明细里没有料号/数量"。
              AND ((h.Value=1 AND u.F_ID IS NOT NULL)
                   OR (h.Value=0 AND COALESCE(f.IS_DEFAULT_FIELDS,0)=1))
            -- 知识型读取按**物理列序**排（= 建表时的业务阅读序：项次→料号→数量→单价→金额）；
            -- 其余场景沿用个人列序，列表观感不变——包括"没有个人列配置"时的 NULL 排最后这一层，
            -- 少了它，默认字段集内的顺序会变，已发布快照就会静默落后（check-snapshot-staleness 会红）。
            ORDER BY CASE WHEN @OrderByPhysicalColumns=1 THEN 0
                          ELSE CASE WHEN u.F_IDX IS NULL THEN 1 ELSE 0 END END,
                     CASE WHEN @OrderByPhysicalColumns=1 THEN COALESCE(pc.column_id,9999)
                          ELSE COALESCE(u.F_IDX,COALESCE(f.VERIFY_INDEX,999)) END,
                     f.F_ID OPTION (OPTIMIZE FOR UNKNOWN);
            """;
        await using var command=new SqlCommand(sql,connection);command.Parameters.Add("@UserId",SqlDbType.NChar,10).Value=userId.Trim();command.Parameters.Add("@MasterTable",SqlDbType.VarChar,100).Value=masterTable;command.Parameters.Add("@TargetTable",SqlDbType.VarChar,100).Value=targetTable;command.Parameters.Add("@OrderByPhysicalColumns",SqlDbType.Bit).Value=orderByPhysicalColumns;command.Parameters.Add("@ModuleId",SqlDbType.Int).Value=moduleId;
        var fields=new List<WorkbenchField>();
        await using(var reader=await command.ExecuteReaderAsync(token))
        {
            while(await reader.ReadAsync(token)){var key=reader.GetString(0).Trim();if(WorkbenchSql.Identifier.IsMatch(key)&&!deniedFields.Contains(key)&&(canViewCost||!reader.GetBoolean(7))&&(canViewSecrecy||!reader.GetBoolean(8))){var isVirtual=reader.GetBoolean(13);var virtualExpression=reader.IsDBNull(14)?null:reader.GetString(14).Trim();var convertFunction=reader.IsDBNull(15)?null:reader.GetString(15).Trim();fields.Add(new(key,reader.GetString(1).Trim(),reader.GetString(2).Trim(),Math.Clamp(reader.GetInt32(3),40,300),reader.IsDBNull(4)?null:reader.GetString(4).Trim(),reader.GetBoolean(5),true,isVirtual?false:reader.GetBoolean(6),reader.GetString(9),reader.IsDBNull(10)?null:reader.GetString(10),reader.IsDBNull(11)?null:reader.GetString(11),reader.IsDBNull(12)?null:reader.GetInt32(12),isVirtual,virtualExpression,convertFunction,CellGroup:reader.IsDBNull(16)?null:reader.GetString(16).Trim(),CellRole:reader.IsDBNull(17)?0:reader.GetInt32(17),CellTitle:reader.IsDBNull(18)?null:reader.GetString(18).Trim()));}}
        }
        var virtualFields=fields.Where(field=>field.IsVirtual).ToList();
        if(virtualFields.Count>0)
        {
            var resolution=await new VirtualColumnResolver(connection).ResolveAsync(targetTable,virtualFields,token);
            if(resolution.UnresolvedKeys.Count>0)
            {
                var dropped=resolution.UnresolvedKeys.ToHashSet(StringComparer.OrdinalIgnoreCase);
                fields=fields.Where(field=>!dropped.Contains(field.Key)).ToList();
            }
        }
        var allowedFields=fields.Select(field=>field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        for(var i=0;i<fields.Count;i++){var field=fields[i];var safe=SanitizeBrowseUrl(field.BrowseUrl,allowedFields);if(safe!=field.BrowseUrl)fields[i]=field with{BrowseUrl=safe};}
        return fields;
    }



    private static string? NormalizeSort(string? value,string table,IReadOnlyList<WorkbenchField> fields)
    {
        if(string.IsNullOrWhiteSpace(value))return null;var allowed=fields.Where(field=>!field.IsVirtual).Select(field=>field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);var result=new List<string>();
        foreach(var part in value.Split(',',StringSplitOptions.TrimEntries|StringSplitOptions.RemoveEmptyEntries)){var tokens=Regex.Split(part.Trim(),"\\s+");if(tokens.Length is <1 or >2)return null;var identifier=tokens[0].Split('.');if(identifier.Length==2&&!identifier[0].Equals(table,StringComparison.OrdinalIgnoreCase))return null;var field=identifier[^1].Trim('[',']');if(!WorkbenchSql.Identifier.IsMatch(field)||!allowed.Contains(field))return null;var direction=tokens.Length==2&&tokens[1].Equals("DESC",StringComparison.OrdinalIgnoreCase)?" DESC":tokens.Length==1||tokens[1].Equals("ASC",StringComparison.OrdinalIgnoreCase)?" ASC":null;if(direction is null)return null;result.Add($"[{field}]{direction}");}
        return result.Count==0?null:string.Join(',',result);
    }
}

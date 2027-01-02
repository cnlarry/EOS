using EOS.API.Data;
using EOS.API.Data.Assistant;
using EOS.API.Errors;
using EOS.API.Features.Assistant.Evaluation;
using EOS.API.Features.Assistant.Governance;
using EOS.API.Features.Assistant.ModelAccess;
using EOS.API.Features.Assistant.Parameters;
using EOS.API.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace EOS.API.Controllers;

/// <summary>
/// 工作助手**管理侧**端点（菜单组 31 / 模块 3101，见 ADR-030）。
///
/// <para>
/// 与 <see cref="AssistantController"/>（个人侧）的分工：那一侧所有数据按 <c>USER_ID</c> 强制隔离，
/// 这一侧面向管理员、能看全系统会话，因此**单独一套端点与仓储**——把跨用户能力塞进个人侧会
/// 破坏它"越权一律看不到"的契约。
/// </para>
///
/// <para>
/// **只看元数据，不看正文**（ADR-030 §2）：这里没有"取某会话的消息"这种端点。要看正文是另一个
/// 需要独立权限位与审计留痕的决定。
/// </para>
///
/// <para>
/// 权限门：读 = 3101 的 <c>Browse</c>，归档/删除 = 3101 的 <c>Edit</c>。
/// </para>
/// </summary>
[ApiController, Authorize, Route("api/v1/admin/assistant")]
public sealed class AssistantAdminController(
    IAssistantAdminRepository repository,
    CurrentUserContext userContext,
    IPermissionService permissions,
    IEnumerable<Features.Assistant.Tools.IAssistantTool> assistantTools,
    IKnowledgeRepository knowledge,
    IAssistantModelCatalog modelCatalog,
    IAssistantModelDiscovery modelDiscovery,
    SystemParameterService parameters,
    AssistantParameterScopeStore scopeStore,
    IAssistantSecretStore modelSecrets,
    AssistantRuntimeRegistry registry,
    IAssistantUsageRepository usageRepository,
    WorkbenchAuditWriter auditWriter,
    IPromptSegments promptSegments,
    AssistantEvalRunner evalRunner,
    IAssistantEvalRepository evalRepository) : ControllerBase
{
    /// <summary>
    /// 受支持的供应商 CODE。**真源是代码里的预设目录**（<see cref="AssistantProviderCatalog"/>），
    /// 不是这里的白名单：库里存的是 CODE，而 CODE 决定了用哪个客户端实现，所以"目录里没有的 CODE"
    /// 存下来只会是一个没人认得的字符串。
    ///
    /// <para>
    /// 它们都走 OpenAI 兼容的 <c>/chat/completions</c>，因此共用一个客户端实现；将来接入线协议不同的
    /// 厂商 = 新增一个 <see cref="IChatModel"/> 实现 + 在目录里登记一行。
    /// </para>
    /// </summary>
    private static bool IsSupportedProvider(string? code) => AssistantProviderCatalog.IsSupported(code);

    /// <summary>
    /// 模型与供应商配置写的留痕。**best-effort、独立于业务事务**：这一层仓储是单例，
    /// 捕获不了 Scoped 的审计写入器，而"当前模型被谁、在哪一步清掉的"必须可回答——
    /// 丢掉一条留痕，好过整个配置面没有任何留痕。
    ///
    /// <para>
    /// 失败路径同样记（<c>result = 0</c>）："切换失败、但同时把原有的当前模型清空了"这类事故
    /// 只记成功的话，审计里恰好什么都看不到，而那正是要查的时刻。
    /// </para>
    /// </summary>
    private Task AuditModelConfigAsync(
        string action, string resourceKey, string summary, byte result, CancellationToken token)
        => auditWriter.WriteBestEffortAsync(
            EOS.API.Security.PermissionModules.AssistantAdmin.ModelUsage,
            resourceKey,
            action,
            summary,
            userContext.UserId,
            "ASSISTANT_MODEL",
            result,
            fieldChanges: null,
            token);

    /// <summary>用途的中文说法：留痕是给人读的，不该把 CHAT / EMBEDDING / JUDGE 这样的枚举名写进去。</summary>
    private static string DescribeKind(AssistantModelKind kind) => kind switch
    {
        AssistantModelKind.Embedding => "嵌入",
        AssistantModelKind.Judge => "判官",
        _ => "对话",
    };

    /// <summary>
    /// 能力面的边界。写在服务端而不是让前端硬编码：这些是"能力面上根本表达不出来"的东西，
    /// 摊在总览页上是为了让"助手不能做什么"与"能做什么"同样可见。
    /// </summary>
    private static readonly object[] MechanismBoundaries =
    [
        new
        {
            title = "权限授予类配置不可代劳",
            detail = "分权与授权（用户、用户组、按钮权限）在能力面上不存在：动作枚举里没有对应成员，"
                + "写入口也不在可触达的仓储方法集合里（结构断言见 NoPrivilegeConfigCallTests）。",
        },
        new
        {
            title = "批核族不可代理",
            detail = "批核 / 解批 / 结案 / 取消结案不在可代理动作里：助手只准备「操作请求卡」，"
                + "真正执行由界面直接调既有端点。",
        },
        new
        {
            title = "会话正文不开放给管理面",
            detail = "菜单组 31 的会话管理只给元数据，不提供对话正文（ADR-030 §2）；"
                + "真要开放，应当是「独立权限位 ＋ 审计留痕」的另一个决定。",
        },
        new
        {
            title = "密钥加密存储、只写不读",
            detail = "供应商密钥由数据保护加密后落库（dbo.ASSISTANT_PROVIDER_SECRET），"
                + "明文只用于对厂商的请求头：不回显前端、不进日志与诊断包（ADR-050）。",
        },
    ];

    /// <summary>归档 / 取消归档。<c>Archived</c> 缺省视为 <c>true</c>——空 body 不该把会话"取消归档"。</summary>
    public sealed record ArchiveSessionRequest(bool? Archived);

    /// <summary>
    /// 新增 / 修改模型的入参。
    ///
    /// <para>
    /// **这里刻意没有密钥字段**：密钥挂在供应商上，只能走单独那条 <c>PUT providers/{id}/key</c>。
    /// 把密钥混进"新增模型"的 body 里，早晚会有人顺手把它写进别的字段或日志。
    /// </para>
    /// </summary>
    /// <summary>
    /// 新增 / 修改**供应商**（端点 + 是否需要密钥 + 默认超时）。
    ///
    /// <para>
    /// <c>Models</c> 是可选的"顺带添加"：界面上"选供应商 → 勾选可用模型"是**一次**提交，走这一个
    /// 请求体。否则要先建供应商、再发 N 个建模型的请求，中间失败会留下半个供应商。
    /// </para>
    ///
    /// <remarks>
    /// 超时/启用/排序写成可空：客户端少传一个字段时应当落到默认值（300 秒 / 启用 / 0），
    /// 而不是悄悄变成"0 秒超时"。校验只对**传了**的值生效。
    /// </remarks>
    /// </summary>
    public sealed record AssistantProviderRequest(
        string? Code,
        string? DisplayName,
        string? BaseUrl,
        bool? ApiKeyRequired,
        int? TimeoutSeconds,
        bool? Enabled,
        int? SortIdx,
        string? Remark,
        IReadOnlyList<AssistantModelRequest>? Models);

    /// <summary>
    /// 新增 / 修改**模型**。
    ///
    /// <para>
    /// **这里刻意没有密钥字段**：密钥挂在供应商上，且只能走单独那条 <c>PUT providers/{id}/key</c>。
    /// 把密钥混进"新增模型"的 body 里，早晚会有人顺手把它存下来——密钥与配置不该走同一条写路径。
    /// </para>
    /// </summary>
    public sealed record AssistantModelRequest(
        int? ProviderId,
        string? ModelCode,
        string? DisplayName,
        int? ContextWindow,
        int? MaxOutputTokens,
        decimal? DefaultTemperature,
        int? TimeoutSeconds,
        decimal? InputPerMillionYuan,
        decimal? OutputPerMillionYuan,
        bool? SupportsTools,
        bool? Enabled,
        int? SortIdx,
        string? Remark,
        /// <summary>
        /// 用途：<c>CHAT</c> / <c>EMBEDDING</c>。**不传 = 沿用原值**（新建时按对话）——
        /// 老客户端与"只改单价"这类编辑不该被迫回传用途，而缺省成对话会让一次编辑把嵌入模型
        /// 变成对话模型（接着因为"对话模型不能有维度"被拒，或更糟：静默改了用途）。
        /// </summary>
        string? Kind,
        /// <summary>嵌入维度（仅嵌入模型）；对话模型必须留空。</summary>
        int? Dimension);

    /// <summary>写入密钥的入参。只进不出——任何端点都不会把它读回来。</summary>
    public sealed record AssistantModelKeyRequest(string? ApiKey);

    /// <summary>写回一个设置项的入参。**空值 = 恢复默认**（删掉覆盖行）。</summary>
    public sealed record AssistantSettingRequest(string? Value);

    /// <summary>一层作用域覆盖的写入请求（3015 页面的「按用户/模块覆盖」）。</summary>
    public sealed record AssistantScopeRequest(string? ScopeType, string? ScopeKey, string? ParamKey, string? Value);

    /// <summary>
    /// 跨用户分页列会话（元数据）。<paramref name="state"/> 三态、<paramref name="owner"/> 按归属用户筛、
    /// <paramref name="sortBy"/><paramref name="sortDir"/> 排序。
    ///
    /// <para>
    /// **排序必须由服务端做**：列表是服务端分页的，在前端排只会排到当前这一页（看着"排了"其实是错的）。
    /// </para>
    /// </summary>
    [HttpGet("sessions")]
    public async Task<IActionResult> ListSessions(
        [FromQuery] int offset = 0,
        [FromQuery] int limit = 50,
        [FromQuery] string? state = null,
        [FromQuery] string? keyword = null,
        [FromQuery] string? owner = null,
        [FromQuery] string? sortBy = null,
        [FromQuery] string? sortDir = null,
        CancellationToken token = default)
    {
        if (!await Can(PermissionModules.AssistantAdmin.SessionAdmin, PermissionAction.Browse, token)) return Forbid();
        var (items, total) = await repository.ListSessionsAsync(
            offset, limit, ParseState(state), keyword, owner,
            ParseSort(sortBy), string.Equals(sortDir, "asc", StringComparison.OrdinalIgnoreCase), token);
        var costBySession = await SessionCostsAsync(items, token);
        return Ok(new
        {
            // 金额是**按这一页会话**算的（列表服务端分页，先取这一页再折算），
            // 所以它随翻页重算，而不是"全表算一遍只取一行"。
            items = items.Select(session => session with
            {
                EstimatedCostYuan = costBySession.TryGetValue(session.Id, out var yuan) ? yuan : 0d,
            }),
            total,
        });
    }

    /// <summary>
    /// 这一页会话各自花了多少钱（元）。**计价只走 <see cref="AssistantCost"/> 一处**：
    /// 按消息记录时所用模型的单价折算，单价找不回（模型已删 / 改过名）时用全局兜底价——
    /// 与用量看板同一套口径。不在 SQL 里再写一份算价，否则"会话金额之和"与"用量看板总成本"
    /// 迟早会分成两个数，而两边看上去都对。
    /// </summary>
    private async Task<IReadOnlyDictionary<long, double>> SessionCostsAsync(
        IReadOnlyList<AssistantSessionDto> sessions, CancellationToken token)
    {
        if (sessions.Count == 0) return new Dictionary<long, double>();
        var usage = await repository.ListSessionModelUsageAsync(
            sessions.Select(session => session.Id).ToList(), token);
        var priceByCode = AssistantUsageView.PriceByCode(await modelCatalog.ListModelsAsync(token));
        return AssistantUsageView.PerSessionCost(usage, priceByCode, registry.Current.Settings.Cost);
    }

    /// <summary>出现过的归属用户（管理页"按用户筛选"的下拉）。</summary>
    [HttpGet("sessions/owners")]
    public async Task<IActionResult> ListOwners(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.SessionAdmin, PermissionAction.Browse, token)) return Forbid();
        return Ok(await repository.ListOwnersAsync(token));
    }

    [HttpPut("sessions/{sessionId:long}/archive")]
    public async Task<IActionResult> ArchiveSession(long sessionId, [FromBody] ArchiveSessionRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.SessionAdmin, PermissionAction.Edit, token)) return Forbid();
        var updated = await repository.ArchiveSessionAsync(sessionId, request?.Archived ?? true, token);
        return updated > 0 ? NoContent() : NotFound();
    }

    /// <summary>
    /// 永久删除会话（连消息，不可恢复）。**只对已归档会话生效**（与个人侧同一口径）：
    /// 仓储 SQL 里带 <c>ARCHIVED_AT IS NOT NULL</c>，所以"还在在列的会话"删不掉。
    /// </summary>
    [HttpDelete("sessions/{sessionId:long}")]
    public async Task<IActionResult> DeleteSession(long sessionId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.SessionAdmin, PermissionAction.Edit, token)) return Forbid();
        var deleted = await repository.DeleteSessionAsync(sessionId, token);
        if (deleted > 0) return NoContent();
        // 没删掉有两种可能，这里分不出来（受影响行数为 0），所以如实把两种都告诉调用方
        return Conflict(ApiProblem.Create(
            StatusCodes.Status409Conflict, "NOT_DELETABLE",
            "会话不存在，或它还在「在列」——只有已归档的会话可以永久删除。"));
    }

    private async Task<bool> Can(int moduleId, PermissionAction action, CancellationToken token) =>
        (await permissions.GetAsync(userContext.UserId, moduleId, token)).Can(action);

    /// <summary>
    /// 机制与工具总览（只读）：当前挂着的工具、可选动作清单与能力面边界。权限门 3104 的 CanBrowse。
    ///
    /// <para>
    /// 数据全部**现算**（工具来自 DI 注册表、动作来自静态目录），不落库也不缓存：
    /// 这份清单的意义就是"代码里现在到底是什么"，缓存反而会让它说谎。
    /// </para>
    /// </summary>
    [HttpGet("mechanism")]
    public async Task<IActionResult> GetMechanism(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Mechanism, PermissionAction.Browse, token)) return Forbid();
        return Ok(new
        {
            tools = assistantTools
                .OrderBy(item => item.Name, StringComparer.Ordinal)
                .Select(item => new
                {
                    name = item.Name,
                    risk = item.Risk.ToString(),
                    description = item.Description,
                    parametersJson = item.ParametersJson,
                }),
            actions = Features.Assistant.Actions.AssistantActionRegistry.All,
            boundaries = MechanismBoundaries,
        });
    }

    /// <summary>知识库集合清单（管理面只读）。权限门 3103 的 CanBrowse。</summary>
    [HttpGet("kb/collections")]
    public async Task<IActionResult> ListKbCollections(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Kb, PermissionAction.Browse, token)) return Forbid();
        return Ok(await knowledge.ListCollectionsAsync(token));
    }

    /// <summary>
    /// 某集合下的文档清单。<paramref name="includeDeleted"/> 为真时连墓碑一起给
    /// —— 知识库现在基本是空的，"看到墓碑"恰恰说明这里曾经有过什么。
    /// </summary>
    [HttpGet("kb/documents")]
    public async Task<IActionResult> ListKbDocuments(
        [FromQuery] string? collectionId,
        [FromQuery] bool includeDeleted = false,
        CancellationToken token = default)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Kb, PermissionAction.Browse, token)) return Forbid();
        if (string.IsNullOrWhiteSpace(collectionId))
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少集合编号。"));
        }
        return Ok(await knowledge.ListDocumentsAsync(collectionId.Trim(), includeDeleted, token));
    }

    /// <summary>
    /// 删除知识库文档（软删墓碑 + 物理移除向量）。权限门 3103 的 CanEdit。
    ///
    /// <para>
    /// **管理面只开放删除，不开放入库**：入库要过敏感扫描与业务引用复核（见 <c>KbController</c>），
    /// 那套门锚在 2302。在这里另开一个入库入口会绕过那条链路，所以不做——要入库仍走原先的通道。
    /// </para>
    /// </summary>
    [HttpDelete("kb/documents/{docId:long}")]
    public async Task<IActionResult> DeleteKbDocument(long docId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Kb, PermissionAction.Edit, token)) return Forbid();
        var deleted = await knowledge.DeleteDocumentAsync(docId, token);
        return deleted
            ? NoContent()
            : NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "文档不存在。"));
    }

    // ==================================================================
    // 3102 模型与用量（见 ADR-030 §3、ADR-050）：两级 —— **供应商**（端点 + 是否需要密钥 + 默认超时）
    // 与**模型**（模型标识 + 上下文窗口 + 单价 + 工具能力）。
    // 密钥只在 PUT providers/{id}/key 与 DELETE providers/{id}/key 上出现，且**只写不读**：
    // 密文由 IAssistantSecretStore 加密后存入 dbo.ASSISTANT_PROVIDER_SECRET，明文永不回显。
    // ==================================================================

    /// <summary>
    /// 预设目录：系统"知道"的主流供应商及其可用模型（端点、上下文窗口、最大输出、是否支持工具）。
    ///
    /// <para>
    /// 放代码里而不是写种子数据：表的语义是"用户配了什么"，目录是"系统知道什么"。界面上
    /// "选供应商 → 自动罗列可用模型 → 勾选落库"靠的就是它，所以它**必须能被前端读到**。
    /// </para>
    /// </summary>
    [HttpGet("presets")]
    public async Task<IActionResult> ListPresets(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Browse, token)) return Forbid();
        return Ok(AssistantProviderCatalog.All.Select(provider => new
        {
            code = provider.Code,
            displayName = provider.DisplayName,
            baseUrl = provider.BaseUrl,
            timeoutSeconds = provider.TimeoutSeconds,
            remark = provider.Remark,
            // 端点、协议、认证头是"能不能发出去"的三件套：前两件是数据（用户可改），
            // 认证头样式由目录给定（它是代码认识的东西）——界面据它决定发哪种头
            authStyle = provider.AuthStyle.ToString(),
            // 能力三态随预设下发：界面据此说"这家没有嵌入端点 / 不支持列出型号"，
            // 而不是让管理员在一个注定失败的端点上反复试
            embedding = provider.Embedding.ToString(),
            modelListing = provider.ModelListing.ToString(),
            models = provider.Models.Select(model => new
            {
                // 用途与维度：嵌入模型不给维度，等于把"尺寸对不对"推迟到运行时才暴露。
                // 用途**必须走 KindCode**（与库里、与前端同一份字面量）：枚举 ToString() 给的是
                // "Chat"，而前端按 'CHAT' 筛。写错过一次，代价是列表里所有模型被静默过滤掉——
                // 界面显示"这家还没有模型"，而库里明明有
                kind = AssistantModelCatalog.KindCode(model.Kind),
                dimension = model.Dimension,
                modelCode = model.ModelCode,
                displayName = model.DisplayName,
                contextWindow = model.ContextWindow,
                maxOutputTokens = model.MaxOutputTokens,
                supportsTools = model.SupportsTools,
                inputPerMillionYuan = model.InputPerMillionYuan,
                outputPerMillionYuan = model.OutputPerMillionYuan,
                defaultTemperature = model.DefaultTemperature,
                remark = model.Remark,
            }),
        }));
    }

    /// <summary>
    /// 向厂商**拉取可用模型清单**（型号清单不硬编码，ADR-030 §12.3；对话与嵌入同一机制）。
    ///
    /// <para>
    /// 权限门用 <c>CanSetup</c> 而不是 <c>CanBrowse</c>：这一步会**带着密钥出网**，不只是读库。
    /// </para>
    ///
    /// <para>
    /// 失败**如实回报**（密钥没配 / 被拒 / 这家没有该端点 / 网络超时各是一种原因，各有各的 code），
    /// 并且**不退回"用预设里那几个旧型号"**——那会把一次失败伪装成一次成功的列表，
    /// 而管理员会拿着过期的型号去落库。
    /// </para>
    /// </summary>
    [HttpGet("models/discover")]
    public async Task<IActionResult> DiscoverModels([FromQuery] int providerId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var provider = await modelCatalog.GetProviderAsync(providerId, token);
        if (provider is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        var result = await modelDiscovery.DiscoverAsync(provider, token);
        if (!result.Ok)
        {
            // 不是 500：这些是"可以用一句话说清、管理员能自己决定下一步"的结果。
            // 技术性失败（网络/超时/5xx）给 503——那是"稍后再试"，与"改配置"不是同一个动作。
            var status = result.Code == AssistantModelDiscovery.FailedCode
                ? StatusCodes.Status503ServiceUnavailable
                : StatusCodes.Status400BadRequest;
            return StatusCode(status, ApiProblem.Create(status, result.Code!, result.Message!));
        }

        return Ok(new
        {
            providerId = provider.ProviderId,
            // 厂商给多少给多少：给不出窗口与最大输出的（多数厂商）就是 null，界面留空由管理员补，
            // **不猜**（猜小的窗口会削历史，猜错的单价会把成本归因算歪——单价这里根本给不出来）
            models = result.Models.Select(model => new
            {
                modelCode = model.ModelCode,
                displayName = model.DisplayName,
                contextWindow = model.ContextWindow,
                maxOutputTokens = model.MaxOutputTokens,
            }),
        });
    }

    /// <summary>
    /// 供应商 + 其下模型（一次给全，界面两级渲染，避免展开一行就发一次请求）。
    ///
    /// <para>
    /// **不含任何密钥明文或密文**，只给"是否需要密钥 + 密钥状态 + 掩码末四位"：
    /// 状态三态为 <c>MISSING</c>（未配置）/ <c>CONFIGURED</c>（已配置）/ <c>UNREADABLE</c>（密文解不开）。
    /// 另外给出"现在到底在用哪个"——<c>current</c> 为 <c>null</c> 就是**尚未配置**：
    /// 界面上必须能一眼看出这件事，而不是等用户打完字发送才报错。
    /// </para>
    /// </summary>
    [HttpGet("providers")]
    public async Task<IActionResult> ListProviders(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Browse, token)) return Forbid();
        var providers = await modelCatalog.ListProvidersAsync(token);
        var models = await modelCatalog.ListModelsAsync(token);
        var secretStatuses = await modelSecrets.ListStatusesAsync(token);
        var snapshot = registry.Current;
        var active = snapshot.Model;

        AssistantSecretStatus StatusOf(int providerId) =>
            secretStatuses.TryGetValue(providerId, out var status) ? status : AssistantSecretStatus.Missing;

        // 无凭据端点不需要密钥，对它而言"密钥已就绪"（供 current* 上的 apiKeyConfigured 判定）
        bool KeyReady(AssistantProviderRow provider) =>
            !provider.ApiKeyRequired || StatusOf(provider.ProviderId).State == AssistantSecretState.Configured;

        // 嵌入侧的"当前"直接从行上取，并沿用与对话侧同一条口径：**供应商被停用 = 名下模型一起下线**。
        // 两条路取法不同是暂时的（对话那份还要带解析后的设置与密钥状态），但判定口径必须一致，
        // 否则会出现"界面上还在用、实际已下发不出去"。
        var currentEmbedding = models.FirstOrDefault(row =>
            row.IsActive && row.Kind == AssistantModelKind.Embedding && row.Enabled
            && providers.Any(item => item.ProviderId == row.ProviderId && item.Enabled));
        var currentEmbeddingProvider = currentEmbedding is null
            ? null
            : providers.First(item => item.ProviderId == currentEmbedding.ProviderId);

        // 判官同样"从行上取"：它不参与对话，没有需要解析的运行时快照（ADR-044 §3 落位在 EOS，
        // 由判分任务自己按 modelId 合成调用参数）。口径与前两者一致：供应商停用 = 名下模型一起下线。
        var currentJudge = models.FirstOrDefault(row =>
            row.IsActive && row.Kind == AssistantModelKind.Judge && row.Enabled
            && providers.Any(item => item.ProviderId == row.ProviderId && item.Enabled));
        var currentJudgeProvider = currentJudge is null
            ? null
            : providers.First(item => item.ProviderId == currentJudge.ProviderId);

        return Ok(new
        {
            providers = providers.Select(provider => new
            {
                providerId = provider.ProviderId,
                code = provider.Code,
                displayName = provider.DisplayName,
                baseUrl = provider.BaseUrl,
                apiKeyRequired = provider.ApiKeyRequired,
                // 密钥状态三态（MISSING / CONFIGURED / UNREADABLE）与掩码末四位：
                // 掩码够确认"配的是哪一个"，不足以还原密钥；明文与密文都不下发
                apiKeyState = DescribeSecretState(StatusOf(provider.ProviderId).State),
                apiKeyMaskedTail = StatusOf(provider.ProviderId).MaskedTail,
                timeoutSeconds = provider.TimeoutSeconds,
                enabled = provider.Enabled,
                sortIdx = provider.SortIdx,
                remark = provider.Remark,
                models = models.Where(row => row.ProviderId == provider.ProviderId).Select(row => new
                {
                    modelId = row.ModelId,
                    providerId = row.ProviderId,
                    modelCode = row.ModelCode,
                    displayName = row.DisplayName,
                    contextWindow = row.ContextWindow,
                    maxOutputTokens = row.MaxOutputTokens,
                    defaultTemperature = row.DefaultTemperature,
                    timeoutSeconds = row.TimeoutSeconds,
                    inputPerMillionYuan = row.InputPerMillionYuan,
                    outputPerMillionYuan = row.OutputPerMillionYuan,
                    supportsTools = row.SupportsTools,
                    isActive = row.IsActive,
                    enabled = row.Enabled,
                    sortIdx = row.SortIdx,
                    remark = row.Remark,
                    // 用途与维度：界面按它分区（对话 / 嵌入），没有它就只能靠模型名猜——
                    // 猜错的后果是把嵌入模型当成对话模型去"设为当前"。
                    // 同样走 KindCode：这里下发的是 'CHAT'/'EMBEDDING'，不是枚举名
                    kind = AssistantModelCatalog.KindCode(row.Kind),
                    dimension = row.Dimension,
                }),
            }),
            current = active is null ? null : new
            {
                modelId = active.ModelId,
                displayName = active.DisplayName,
                modelCode = active.ModelCode,
                providerId = active.ProviderId,
                providerCode = active.ProviderCode,
                providerDisplayName = active.ProviderDisplayName,
                contextWindow = snapshot.Settings.ContextWindow,
                timeoutSeconds = snapshot.Settings.TimeoutSeconds,
                supportsTools = snapshot.Settings.SupportsTools,
                apiKeyConfigured = snapshot.IsConfigured,
            },
            // 嵌入模型另给一条"当前"：迁移 307 之后两个用途各至多一条当前，
            // 而 chat 那份走的是运行时快照（它带着解析后的设置）。嵌入目前只从行上读——
            // 它的调用链（批次 B）还没落地，先让界面能如实显示"配了没有"。
            currentEmbedding = currentEmbedding is null ? null : new
            {
                modelId = currentEmbedding.ModelId,
                displayName = currentEmbedding.DisplayName,
                modelCode = currentEmbedding.ModelCode,
                providerId = currentEmbedding.ProviderId,
                providerCode = currentEmbeddingProvider!.Code,
                providerDisplayName = currentEmbeddingProvider.DisplayName,
                dimension = currentEmbedding.Dimension,
                apiKeyConfigured = KeyReady(currentEmbeddingProvider),
            },
            // 判官的"当前"：同样只从行上取。没配就是 null——判分任务会回落到对话当前模型，
            // 并在 verdict 里记 fallback，界面据此显示"未单独配置"。
            currentJudge = currentJudge is null ? null : new
            {
                modelId = currentJudge.ModelId,
                displayName = currentJudge.DisplayName,
                modelCode = currentJudge.ModelCode,
                providerId = currentJudge.ProviderId,
                providerCode = currentJudgeProvider!.Code,
                providerDisplayName = currentJudgeProvider.DisplayName,
                apiKeyConfigured = KeyReady(currentJudgeProvider),
            },
        });
    }

    /// <summary>
    /// 新增供应商（可顺带批量添加它的模型）。密钥不在这个 body 里，要另外用
    /// <c>PUT providers/{id}/key</c> 写一次。
    /// </summary>
    [HttpPost("providers")]
    public async Task<IActionResult> CreateProvider(
        [FromBody] AssistantProviderRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        if (request is null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少请求体。"));
        }

        var error = ValidateProvider(request);
        if (error is not null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", error));
        }

        // 先把要顺带添加的模型**全部校验一遍**再落库：否则第 3 个模型参数不对时，
        // 供应商已经建好了，留下一个半截的配置要人手工收拾
        var modelWrites = new List<AssistantModelWrite>();
        foreach (var model in request.Models ?? [])
        {
            var modelError = ValidateModel(model);
            if (modelError is not null)
            {
                return BadRequest(ApiProblem.Create(
                    StatusCodes.Status400BadRequest, "INVALID_ARGUMENT",
                    $"模型「{model.ModelCode ?? "未命名"}」：{modelError}"));
            }

            modelWrites.Add(ToModelWrite(model, providerId: 0));
        }

        var write = ToProviderWrite(request);
        // CODE 上有唯一约束（它决定用哪个客户端实现）。撞上去原本会抛 SqlException → 500 与一句
        // 看不懂的英文，所以在这里先挡一次，把"为什么不能加"说清楚。
        var existing = await modelCatalog.ListProvidersAsync(token);
        if (existing.Any(item => string.Equals(item.Code, write.Code, StringComparison.OrdinalIgnoreCase)))
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "PROVIDER_CODE_EXISTS",
                $"已经有一个「{write.Code}」供应商了。CODE 决定用哪个客户端实现，所以同类型只能有一个接入点；"
                + "要用另一把密钥或另一个端点，请先删掉已有的那一个，或改用「自定义」。"));
        }

        var providerId = await modelCatalog.CreateProviderAsync(write, userContext.UserId, token);
        var created = 0;
        if (modelWrites.Count > 0)
        {
            // 供应商主键要等落库之后才有，所以这里补上再批量插
            created = await modelCatalog.CreateModelsAsync(
                [.. modelWrites.Select(write => write with { ProviderId = providerId })],
                userContext.UserId, token);
        }

        return Ok(new { providerId, modelsCreated = created });
    }

    /// <summary>新增单个模型（挂到某个已有供应商下）。</summary>
    [HttpPost("models")]
    public async Task<IActionResult> CreateModel([FromBody] AssistantModelRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        if (request is null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少请求体。"));
        }

        if (request.ProviderId is not { } providerId)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少供应商。"));
        }

        if (await modelCatalog.GetProviderAsync(providerId, token) is not { } provider)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        var error = ValidateModel(request);
        if (error is not null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", error));
        }

        // 身份是 (供应商, 型号, 用途)：同一型号允许在对话 / 判官各存一条（判官要单独钉住），
        // 但同一用途只能一条。先在这里挡一次，免得界面看到的是唯一键抛出的英文 SQL 错误。
        var write = ToModelWrite(request, providerId);
        var existing = await modelCatalog.ListModelsAsync(token);
        if (existing.Any(item => item.ProviderId == providerId
            && string.Equals(item.ModelCode, write.ModelCode, StringComparison.OrdinalIgnoreCase)
            && item.Kind == write.Kind))
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "MODEL_EXISTS",
                $"「{provider.DisplayName}」下已经有型号「{write.ModelCode}」的{DescribeKind(write.Kind)}模型了；"
                + "同一型号可以在不同用途各存一条（例如既做对话又做判官），但同一用途只能有一条。"));
        }

        var modelId = await modelCatalog.CreateModelAsync(write, userContext.UserId, token);
        return Ok(new { modelId });
    }

    /// <summary>修改供应商（端点 / 是否需要密钥 / 默认超时 / 启用）。改完要让快照跟着变。</summary>
    [HttpPut("providers/{providerId:int}")]
    public async Task<IActionResult> UpdateProvider(
        int providerId, [FromBody] AssistantProviderRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        if (request is null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少请求体。"));
        }

        var error = ValidateProvider(request);
        if (error is not null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", error));
        }

        var write = ToProviderWrite(request);
        // 改 CODE 等同于换客户端实现，同样要防撞唯一约束（否则又是一个 500 而不是一句说明）
        var others = await modelCatalog.ListProvidersAsync(token);
        if (others.Any(item => item.ProviderId != providerId
            && string.Equals(item.Code, write.Code, StringComparison.OrdinalIgnoreCase)))
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "PROVIDER_CODE_EXISTS",
                $"已经有一个「{write.Code}」供应商了，不能把这一条也改成它。"));
        }

        var updated = await modelCatalog.UpdateProviderAsync(
            providerId, write, userContext.UserId, token);
        if (!updated)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        // 端点/超时/启用都可能被改到，而它们直接决定正在用的那个模型怎么发请求：
        // 不刷新的话，界面显示"改好了"，实际还在用旧的值发。
        await registry.RefreshAsync(token);
        return NoContent();
    }

    /// <summary>
    /// 写入供应商密钥：服务端用 Data Protection 加密后落库（<c>dbo.ASSISTANT_PROVIDER_SECRET</c>），
    /// 读取时解密用于发请求；界面只拿回掩码末四位（ADR-050）。
    /// 成功后返回掩码末四位，供界面确认"配上了"。
    ///
    /// <para>
    /// 密钥挂在**供应商**上：一次配置，该供应商名下所有模型共用——这也是一把密钥的真实用法。
    /// </para>
    /// </summary>
    [HttpPut("providers/{providerId:int}/key")]
    public async Task<IActionResult> SetProviderKey(
        int providerId, [FromBody] AssistantModelKeyRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var provider = await modelCatalog.GetProviderAsync(providerId, token);
        if (provider is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        // 不需要凭据的端点：这里没有"密钥"可写，说清而不是写一把永远不会被用到的密钥
        if (!provider.ApiKeyRequired)
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "PROVIDER_WITHOUT_KEY",
                $"供应商「{provider.DisplayName}」标记为不需要凭据，无需设置密钥；"
                + "如果这个端点其实需要密钥，请先在「编辑」里打开「需要密钥」。"));
        }

        if (string.IsNullOrWhiteSpace(request?.ApiKey))
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "密钥不能为空。"));
        }

        await modelSecrets.WriteAsync(providerId, request.ApiKey.Trim(), userContext.UserId, token);
        // 换密钥必须重建快照：否则进程内还拿着旧密钥，表现是"界面说配好了，聊天却 401"
        await registry.RefreshAsync(token);
        var status = await modelSecrets.GetStatusAsync(providerId, token);
        return Ok(new
        {
            providerId,
            apiKeyState = DescribeSecretState(status.State),
            configured = status.State == AssistantSecretState.Configured,
            maskedTail = status.MaskedTail,
        });
    }

    /// <summary>
    /// 清除供应商密钥：只删密文行（供应商与模型配置不动），需重新录入才能再次调用。
    /// 权限门与写入同一条（<c>CanSetup</c>）。
    /// </summary>
    [HttpDelete("providers/{providerId:int}/key")]
    public async Task<IActionResult> ClearProviderKey(int providerId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var provider = await modelCatalog.GetProviderAsync(providerId, token);
        if (provider is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        await modelSecrets.ClearAsync(providerId, token);
        await registry.RefreshAsync(token);
        return NoContent();
    }

    /// <summary>密钥状态编码：与前端同一份全大写字面量（不能用枚举 ToString，那是 MISSING/Unreadable 混写）。</summary>
    internal static string DescribeSecretState(AssistantSecretState state) => state switch
    {
        AssistantSecretState.Configured => "CONFIGURED",
        AssistantSecretState.Unreadable => "UNREADABLE",
        _ => "MISSING",
    };

    /// <summary>
    /// 删除供应商。**名下还有模型就删不掉**：级联删会一次带走整家供应商的配置，手滑代价太大。
    /// </summary>
    [HttpDelete("providers/{providerId:int}")]
    public async Task<IActionResult> DeleteProvider(int providerId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var provider = await modelCatalog.GetProviderAsync(providerId, token);
        if (provider is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        var modelCount = await modelCatalog.CountModelsAsync(providerId, token);
        if (modelCount > 0)
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "PROVIDER_HAS_MODELS",
                $"该供应商下还有 {modelCount} 个模型，请先删除它们再删供应商。"));
        }

        await modelCatalog.DeleteProviderAsync(providerId, token);
        return NoContent();
    }

    /// <summary>修改模型（不含密钥，也不改"是否当前"——那是单独的动作）。</summary>
    [HttpPut("models/{modelId:int}")]
    public async Task<IActionResult> UpdateModel(
        int modelId, [FromBody] AssistantModelRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        if (request is null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "缺少请求体。"));
        }

        var row = await modelCatalog.GetModelAsync(modelId, token);
        if (row is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "模型不存在。"));
        }

        // 没传 ProviderId 就沿用原供应商：编辑模型时前端不必重复回传它
        var providerId = request.ProviderId ?? row.ProviderId;
        if (await modelCatalog.GetProviderAsync(providerId, token) is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "供应商不存在。"));
        }

        var error = ValidateModel(request, row.Kind);
        if (error is not null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", error));
        }

        var write = ToModelWrite(request, providerId, row.Kind);

        // 改用途 = 把这条模型搬到另一个槽。它若正作为原用途的当前模型，搬走会让那个用途
        // 静默变成"未配置"，而新槽里还可能撞上已有的当前模型（筛选唯一索引）。
        // 所以这里要求先把"当前"取消掉，再改用途——一步一个动作，出问题时看得见是哪一步。
        if (write.Kind != row.Kind && row.IsActive)
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "MODEL_KIND_IS_ACTIVE",
                $"这条模型正作为{DescribeKind(row.Kind)}的当前模型；改用途会把它搬走，"
                + $"让「{DescribeKind(row.Kind)}」立刻变成未配置。请先「取消{DescribeKind(row.Kind)}当前」，再改用途。"));
        }

        // 改标识 / 改用途都可能撞上同供应商同用途的另一条（身份 = 供应商 + 型号 + 用途）：
        // 先挡一次，别让唯一键在界面留下一句英文 SQL 错误
        var others = await modelCatalog.ListModelsAsync(token);
        if (others.Any(item => item.ModelId != modelId
            && item.ProviderId == providerId
            && string.Equals(item.ModelCode, write.ModelCode, StringComparison.OrdinalIgnoreCase)
            && item.Kind == write.Kind))
        {
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "MODEL_EXISTS",
                $"这个供应商下已经有型号「{write.ModelCode}」的{DescribeKind(write.Kind)}模型了，"
                + "同一用途不能重复。"));
        }

        var updated = await modelCatalog.UpdateModelAsync(
            modelId, write, userContext.UserId, token);
        if (!updated)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "模型不存在。"));
        }

        // 改的若是当前这一行（模型标识/窗口/输出/温度/超时/单价…），必须让快照跟着变，
        // 否则界面显示改了、实际还在用旧的
        await registry.RefreshAsync(token);
        return NoContent();
    }

    /// <summary>
    /// 设为当前模型。**要求该供应商的密钥已配置**：把一个没有密钥的模型设成当前，会让所有人的助手
    /// 立刻不可用，而界面上看不出原因——所以在这里挡住，并说清先做哪一步。
    /// </summary>
    [HttpPost("models/{modelId:int}/activate")]
    public async Task<IActionResult> ActivateModel(int modelId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var row = await modelCatalog.GetModelAsync(modelId, token);
        if (row is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "模型不存在。"));
        }

        var provider = await modelCatalog.GetProviderAsync(row.ProviderId, token);
        if (provider is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "模型所属的供应商不存在。"));
        }

        if (!row.Enabled || !provider.Enabled)
        {
            await AuditModelConfigAsync("MODEL_ACTIVATE_REJECTED", $"{modelId}",
                $"未设为当前（{DescribeKind(row.Kind)}）：{row.ModelCode} 或它所属的供应商处于停用状态"
                + $"（模型启用={row.Enabled}，供应商「{provider.DisplayName}」启用={provider.Enabled}）。",
                0, token);
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "MODEL_DISABLED",
                row.Enabled ? "该模型所属的供应商已停用，请先启用供应商。" : "已停用的模型不能设为当前，请先启用它。"));
        }

        // 需要密钥的供应商必须已解密可用；不需要凭据的端点（ApiKeyRequired=false）
        // 没有"还没配"可言——不加这一句会把合法的无密钥端点永远挡在"设为当前"之外
        if (provider.ApiKeyRequired)
        {
            var secret = await modelSecrets.ReadAsync(row.ProviderId, token);
            if (secret.State != AssistantSecretState.Configured)
            {
                var unreadable = secret.State == AssistantSecretState.Unreadable;
                await AuditModelConfigAsync("MODEL_ACTIVATE_REJECTED", $"{modelId}",
                    $"未设为当前（{DescribeKind(row.Kind)}）：{row.ModelCode} 所用的供应商密钥"
                    + (unreadable ? "无法解密（密钥环缺失或已更换）。" : "尚未录入。"),
                    0, token);
                return Conflict(ApiProblem.Create(
                    StatusCodes.Status409Conflict, "MODEL_KEY_NOT_CONFIGURED",
                    unreadable
                        ? $"供应商「{provider.DisplayName}」保存的密钥无法解密（密钥环缺失或已更换）。"
                            + "请先重新录入密钥，再设为当前——否则整个助手的模型调用会立刻失败。"
                        : $"供应商「{provider.DisplayName}」的密钥还没有录入。"
                            + "请先用「密钥」录入一次，再设为当前——否则整个助手的模型调用会立刻失败。"));
            }
        }

        if (!await modelCatalog.ActivateModelAsync(modelId, row.Kind, userContext.UserId, token))
        {
            await AuditModelConfigAsync("MODEL_ACTIVATE_FAILED", $"{modelId}",
                $"切换失败（{DescribeKind(row.Kind)}）：{row.ModelCode} 或它所属的供应商在切换的那一刻已不可用；"
                + "原有的当前模型未改动。",
                0, token);
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "ACTIVATE_FAILED",
                "切换失败：该模型或它所属的供应商在切换的那一刻已不可用（被停用或已删除）。"
                + "请刷新后确认两者都已启用，再试一次——本次切换**没有**改动原有的当前模型。"));
        }

        await registry.RefreshAsync(token);
        await AuditModelConfigAsync("MODEL_ACTIVATE", $"{modelId}",
            $"把 {row.ModelCode} 设为当前{DescribeKind(row.Kind)}模型（供应商「{provider.DisplayName}」）。",
            1, token);
        return NoContent();
    }

    /// <summary>
    /// 取消当前模型：该**用途**回到"未配置"（供应商与模型都留着，只是没有"当前"）。
    ///
    /// <para>
    /// 用途必须显式给：默认对话会让"取消嵌入模型"的请求悄悄把对话模型清掉——两个用途共用这条端点，
    /// 而清错的那一个不会有任何报错。
    /// </para>
    /// </summary>
    [HttpPost("models/active/clear")]
    public async Task<IActionResult> ClearActiveModel(
        [FromQuery] string? kind, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var target = ParseModelKind(kind);
        if (target is null)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "用途只能是 CHAT、EMBEDDING 或 JUDGE。"));
        }

        var before = await modelCatalog.GetActiveAsync(target.Value, token);
        await modelCatalog.ClearActiveModelAsync(target.Value, token);
        await registry.RefreshAsync(token);
        await AuditModelConfigAsync("MODEL_ACTIVE_CLEAR", before is null ? "-" : $"{before.Model.ModelId}",
            before is null
                ? $"取消当前{DescribeKind(target.Value)}模型：本来就没有设置当前模型，本次无变化。"
                : $"取消当前{DescribeKind(target.Value)}模型：{before.Model.ModelCode}"
                  + $"（供应商「{before.Provider.DisplayName}」）不再是当前模型。",
            1, token);
        return NoContent();
    }

    /// <summary>删除模型。**当前模型删不掉**：删掉它会让助手在无人察觉的情况下变成"未配置"。</summary>
    [HttpDelete("models/{modelId:int}")]
    public async Task<IActionResult> DeleteModel(int modelId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Setup, token)) return Forbid();
        var row = await modelCatalog.GetModelAsync(modelId, token);
        if (row is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "模型不存在。"));
        }

        if (row.IsActive)
        {
            await AuditModelConfigAsync("MODEL_DELETE_REJECTED", $"{modelId}",
                $"未删除{DescribeKind(row.Kind)}模型 {row.ModelCode}：它正被用作当前模型。",
                0, token);
            return Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "MODEL_IN_USE", "正在使用这个模型，不能删除；请先切换到别的模型或取消当前。"));
        }

        await modelCatalog.DeleteModelAsync(modelId, token);
        await AuditModelConfigAsync("MODEL_DELETE", $"{modelId}",
            $"删除{DescribeKind(row.Kind)}模型 {row.ModelCode}（供应商 {row.ProviderId}）。",
            1, token);
        return NoContent();
    }

    /// <summary>
    /// 用量：近 N 天**按模型**与**按天**的聚合 + 当日总览。权限门 3102 的 CanBrowse。
    ///
    /// <para>
    /// 按模型这一档此前根本没有：<c>ASSISTANT_MESSAGE.MODEL_NAME</c> 一直是只写不聚合，
    /// 于是"换了模型之后用量怎么变的"无从回答。
    /// </para>
    /// </summary>
    [HttpGet("usage")]
    public async Task<IActionResult> GetModelUsage([FromQuery] int days = 30, CancellationToken token = default)
    {
        if (!await Can(PermissionModules.AssistantAdmin.ModelUsage, PermissionAction.Browse, token)) return Forbid();
        var window = Math.Clamp(days, 1, 180);
        var todayStart = new DateTimeOffset(DateTime.UtcNow.Date, TimeSpan.Zero);
        var since = new DateTimeOffset(DateTime.UtcNow.Date.AddDays(-(window - 1)), TimeSpan.Zero);
        var cost = registry.Current.Settings.Cost;
        // 按**模型单价**计价：看板上的成本要和台账里实际扣掉的钱用同一套口径。两边对不上，
        // 正是"配了单价却不消费"最容易露出来的样子。同一型号可能有对话 + 判官两行，
        // 查找表的取舍规则在 AssistantUsageView.PriceByCode 里（按型号聚合只能定一条价）。
        var priceByCode = AssistantUsageView.PriceByCode(await modelCatalog.ListModelsAsync(token));

        var models = await usageRepository.GetPerModelUsageAsync(since, token);
        var trend = await usageRepository.GetDailyTrendAsync(since, token);
        var today = await usageRepository.GetGlobalDailyUsageAsync(todayStart, token);

        return Ok(new
        {
            days = window,
            since,
            today = new
            {
                requests = today.Requests,
                promptTokens = today.PromptTokens,
                completionTokens = today.CompletionTokens,
                estimatedCostYuan = Math.Round(AssistantCost.Calculate(today.PromptTokens, today.CompletionTokens, cost), 4),
            },
            models = AssistantUsageView.ByModel(models, priceByCode, cost),
            trend = AssistantUsageView.ByDay(trend, cost),
            caps = new
            {
                userDailyCapYuan = cost.UserDailyCapYuan,
                globalDailyCapYuan = cost.GlobalDailyCapYuan,
            },
        });
    }

    // ==================================================================
    // 3105 助手设置（见 ADR-030 §8）：全局策略参数。
    // 参数的**声明**在代码（AssistantParameterCatalog），**取值**在 dbo.SYS_PARAMETER 的 OWNER_MODULE = 3105；
    // 两者按批同步生长。读写都经 SystemParameterService —— 参数只有一个存储、一套类型校验与审计路径
    // （§4.3：端点仍挂在 3105 自己这里，写门是 CanSetup，不走通用设置端点那条 CanEdit 的通道）。
    // ==================================================================

    /// <summary>
    /// 设置项清单，**按域分组**。每一项都带上代码里的默认值、单位、取值范围与读取方，
    /// 界面因此能显示"改过没有、默认是多少、谁在读它、填错了会怎样"。
    ///
    /// <para>
    /// 另外把 <c>problems</c> 一并给出：库里的值解析不了时（有人手改过库、或升级后格式变了），
    /// 界面要能**当场看见**它被忽略了——而不是显示着 5 元、实际按默认值跑，谁也不知道为什么。
    /// </para>
    /// </summary>
    [HttpGet("settings")]
    public async Task<IActionResult> ListSettings(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Browse, token)) return Forbid();

        var list = await parameters.ListAsync(AssistantParameterCatalog.OwnerModule, token);
        var rows = list.Groups.SelectMany(group => group.Parameters).ToList();
        var byKey = rows.ToDictionary(row => row.Key, StringComparer.OrdinalIgnoreCase);

        return Ok(new
        {
            groups = AssistantParameterCatalog.Groups.Select(group => new
            {
                code = group.Code,
                label = group.Label,
                seq = group.Seq,
            }),
            items = AssistantParameterCatalog.All.Select(descriptor =>
            {
                byKey.TryGetValue(descriptor.Key, out var row);
                return new
                {
                    key = descriptor.Key,
                    displayName = descriptor.DisplayName,
                    groupCode = descriptor.Group,
                    groupLabel = AssistantParameterCatalog.FindGroup(descriptor.Group)?.Label,
                    seqNo = AssistantParameterCatalog.SeqNoOf(descriptor),
                    valueType = descriptor.ValueType,
                    unit = descriptor.Unit,
                    description = descriptor.Description,
                    rangeHint = AssistantParameterCatalog.DescribeRange(descriptor),
                    defaultValue = descriptor.DefaultValue,
                    consumers = descriptor.Consumers,
                    // value 为 null = 没覆盖过，用的就是默认值
                    value = row?.Value,
                    isOverridden = row?.Value is not null,
                    updatedAt = row?.UpdatedAt,
                    updatedBy = row?.UpdatedBy,
                };
            }),
            problems = AssistantParameterResolver.Interpret(rows).Problems,
        });
    }

    /// <summary>
    /// 写回一个设置项。**空值 = 恢复默认**：把取值列清空（而不是存一个空串）——
    /// 存空串会让默认值永远拿不回来。
    /// </summary>
    [HttpPut("settings/{key}")]
    public async Task<IActionResult> UpdateSetting(
        string key, [FromBody] AssistantSettingRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Setup, token)) return Forbid();
        return await SaveSettingAsync(key, request?.Value, token);
    }

    /// <summary>恢复默认：清空取值，回到代码默认值（标量参数则回到 <c>DEFAULT_VALUE</c>）。</summary>
    [HttpDelete("settings/{key}")]
    public async Task<IActionResult> ResetSetting(string key, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Setup, token)) return Forbid();
        return await SaveSettingAsync(key, null, token);
    }

    /// <summary>
    /// 保存与恢复默认的公共路径。两步：
    /// ① 用**参数目录的解析器**校验取值（与生效时同一份实现，所以"保存时通过、生效时被忽略"不可能发生）；
    /// ② 经 <see cref="SystemParameterService.SaveAsync"/> 落库并留痕——类型与归属由它再挡一次。
    /// </summary>
    private async Task<IActionResult> SaveSettingAsync(string key, string? value, CancellationToken token)
    {
        var descriptor = AssistantParameterCatalog.Find(key);
        if (descriptor is null)
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "未知的设置项。"));
        }

        if (!AssistantParameterCatalog.TryNormalize(descriptor, value, out var normalized, out var problem))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", $"{descriptor.DisplayName}：{problem}。"));
        }

        // 目录不许出现的键（红线 / 凭据）在这里也拦一次：正常路径到不了，但"到不了"要靠代码而不是靠界面
        if (AssistantParameterCatalog.RedLineKeys.Contains(descriptor.Key)
            || AssistantParameterCatalog.CredentialKeys.Contains(descriptor.Key))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "该键不是可写的助手参数。"));
        }

        var result = await parameters.SaveAsync(
            AssistantParameterCatalog.OwnerModule,
            new Dictionary<string, string?> { [descriptor.Key] = normalized },
            userContext.UserId,
            token);

        if (result.Errors.Count > 0)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", string.Join("；", result.Errors)));
        }

        // 改完立刻重建快照：否则就成了"保存了但要等重启"——那正是 §8 要消掉的体验
        await registry.RefreshAsync(token);
        return NoContent();
    }

    // ==================================================================
    // 3105 助手设置 → **作用域覆盖**（ADR-030 §6.2）：把某一层的值压到全局之上。
    // 优先级 用户 > 模块 > 全局；"哪条参数可被覆盖、出现在哪些层、能否往那个方向走"
    // 全部由参数目录与 AssistantParameterScopeRules 判定——**保存与生效共用那一份判断**。
    // ==================================================================

    /// <summary>
    /// 当前的覆盖清单 + **哪些参数允许被覆盖、允许出现在哪些层**。
    /// 可选项由服务端给出，界面不自己判断"这条能不能覆盖"。
    /// </summary>
    [HttpGet("settings/scopes")]
    public async Task<IActionResult> ListScopes(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Browse, token)) return Forbid();

        var rows = await scopeStore.ListAllAsync(token);
        return Ok(new
        {
            items = rows.Select(row => new
            {
                scopeType = row.ScopeType,
                scopeKey = row.ScopeKey,
                // 显示名（模块名 / 员工姓名）：不带这一列，界面上的"1401"与"wangwu"认不出是谁。
                // 解析不到就是 null，由界面决定要不要多写一行——不回落成键名
                scopeLabel = row.Label,
                paramKey = row.ParamKey,
                value = row.Value,
                updatedBy = row.UpdatedBy,
                updatedAt = row.UpdatedAt,
            }),
            scopable = AssistantParameterCatalog.All
                .Where(item => item.Layers != AssistantParameterScopeLayers.None)
                .Select(item => new
                {
                    key = item.Key,
                    displayName = item.DisplayName,
                    valueType = item.ValueType,
                    unit = item.Unit,
                    displayNameOfPolicy = item.ScopePolicy == AssistantParameterScopePolicy.Tighten
                        ? "只能收紧（关得掉、放不开）"
                        : "可放宽",
                    layers = LayersOf(item),
                    rangeHint = AssistantParameterCatalog.DescribeRange(item),
                }),
        });
    }

    /// <summary>
    /// 写入一层覆盖。**空值 = 清掉这一项在这一层的覆盖**（回到上层取值），
    /// 与 3105 主页面"恢复默认"同一口径。
    /// </summary>
    [HttpPut("settings/scopes")]
    public async Task<IActionResult> UpsertScope(
        [FromBody] AssistantScopeRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Setup, token)) return Forbid();
        if (!AssistantParameterScopeRules.TryParseType(request?.ScopeType, out var scopeType))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "未知的作用域类型（只支持 MODULE / USER）。"));
        }

        var scopeKey = request!.ScopeKey?.Trim() ?? string.Empty;
        if (scopeKey.Length == 0 || scopeKey.Length > 50)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "作用域对象不能为空，且不超过 50 个字符。"));
        }

        var descriptor = AssistantParameterCatalog.Find(request.ParamKey);
        if (descriptor is null)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "未知的设置项。"));
        }

        if (descriptor.ScopePolicy == AssistantParameterScopePolicy.None)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT",
                $"{descriptor.DisplayName} 不可作用域化——这类参数只允许全库一个值。"));
        }

        var isUserLayer = scopeType == AssistantParameterScopeRules.User;
        if (!AssistantParameterCatalog.AllowsLayer(descriptor, scopeType))
        {
            var allowed = string.Join('、', LayersOf(descriptor).Select(item => item == "USER" ? "按用户" : "按模块"));
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT",
                $"{descriptor.DisplayName} 没有声明可被{(isUserLayer ? "用户" : "模块")}覆盖（允许：{allowed}）。"));
        }

        if (!await scopeStore.ScopeKeyExistsAsync(scopeType, scopeKey, token))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT",
                $"{(isUserLayer ? "用户" : "模块")}「{scopeKey}」不存在——"
                + "写进来也永远匹配不上任何请求，所以这里直接拒绝。"));
        }

        // 空值 = 清掉这一层，不必再校验取值
        if (string.IsNullOrWhiteSpace(request.Value))
        {
            await scopeStore.UpsertAsync(scopeType, scopeKey, descriptor.Key, null, userContext.UserId, token);
            return NoContent();
        }

        if (!AssistantParameterCatalog.TryNormalize(descriptor, request.Value, out var normalized, out var problem))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", $"{descriptor.DisplayName}：{problem}。"));
        }

        // 松紧方向：收紧型的"上层"就是全局值（收紧型只允许声明一层，见目录里的 ValidateCatalog）
        var upperValue = registry.Current.ParameterRows
            .FirstOrDefault(row => string.Equals(row.Key, descriptor.Key, StringComparison.OrdinalIgnoreCase))
            ?.EffectiveValue;
        if (!AssistantParameterScopeRules.IsTightenAllowed(descriptor, upperValue, normalized, out var tightenProblem))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", $"{descriptor.DisplayName}：{tightenProblem}。"));
        }

        await scopeStore.UpsertAsync(scopeType, scopeKey, descriptor.Key, normalized, userContext.UserId, token);
        return NoContent();
    }

    /// <summary>清掉某一层的全部覆盖（用户在界面上把这一层整个撤掉）。</summary>
    [HttpDelete("settings/scopes/{scopeType}/{scopeKey}")]
    public async Task<IActionResult> DeleteScopeLayer(
        string scopeType, string scopeKey, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Setup, token)) return Forbid();
        if (!AssistantParameterScopeRules.TryParseType(scopeType, out var type))
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "未知的作用域类型。"));
        }

        await scopeStore.DeleteLayerAsync(type, scopeKey.Trim(), token);
        return NoContent();
    }

    /// <summary>该参数声明的层（供界面显示"允许按模块 / 按用户覆盖"）。</summary>
    private static IReadOnlyList<string> LayersOf(AssistantParameterDescriptor descriptor)
    {
        var layers = new List<string>();
        if (descriptor.Layers.HasFlag(AssistantParameterScopeLayers.Module)) layers.Add("MODULE");
        if (descriptor.Layers.HasFlag(AssistantParameterScopeLayers.User)) layers.Add("USER");
        return layers;
    }

    /// <summary>校验供应商入参；返回 null 表示通过。宁可在这里把话说明白，也不要让一次必然失败的保存悄悄成功。</summary>
    private static string? ValidateProvider(AssistantProviderRequest request)
    {
        if (!IsSupportedProvider(request.Code))
        {
            return $"未知的供应商；可选：{string.Join("、", AssistantProviderCatalog.SupportedCodes)}。";
        }

        var displayName = request.DisplayName?.Trim() ?? string.Empty;
        if (displayName.Length == 0) return "显示名不能为空。";
        if (displayName.Length > 100) return "显示名不能超过 100 个字符。";

        var baseUrl = request.BaseUrl?.Trim() ?? string.Empty;
        if (baseUrl.Length == 0) return "端点不能为空。";
        if (baseUrl.Length > 300) return "端点不能超过 300 个字符。";
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
        {
            return "端点必须是完整 URL（含 http/https）。";
        }

        if (request.TimeoutSeconds is { } timeout && timeout is < 10 or > 3600)
        {
            return "超时需要在 10–3600 秒之间。";
        }

        if (request.SortIdx is { } sortIdx && sortIdx is < 0 or > 9999) return "排序号需要在 0–9999 之间。";
        if (request.Remark is { Length: > 200 }) return "备注不能超过 200 个字符。";
        return null;
    }

    /// <summary>
    /// 校验模型入参；返回 null 表示通过。
    ///
    /// <para>
    /// 窗口/输出/温度/单价/超时**都允许留空**——留空的语义各不相同（未知 / 用厂商默认 / 用供应商默认 /
    /// 用全局兜底价），所以这里只校验"传了的那个值"，不把留空当成 0。
    /// </para>
    /// </summary>
    internal static string? ValidateModel(
        AssistantModelRequest request, AssistantModelKind fallbackKind = AssistantModelKind.Chat)
    {
        // 用途先定下来：后面的维度校验取决于它是对话还是嵌入。不传 = 沿用原值（编辑）或对话（新建）
        var kind = ParseModelKind(request.Kind) ?? fallbackKind;
        if (request.Kind is { Length: > 0 } raw && ParseModelKind(raw) is null)
        {
            return "用途只能是 CHAT、EMBEDDING 或 JUDGE。";
        }

        if (kind == AssistantModelKind.Embedding)
        {
            // 维度不是可选项：没有它，集合写入与检索都无从判断"这个向量能不能存"
            if (request.Dimension is not { } dimension)
            {
                return "嵌入模型必须给维度（例如 1024）——它与知识库集合登记的维度必须一致，"
                    + "否则入库会被拒。";
            }

            if (dimension is < 1 or > 20000)
            {
                return "嵌入维度需要在 1–20000 之间（与库里的检查约束同源）。";
            }
        }
        else if (request.Dimension is not null)
        {
            return "对话模型没有维度，请留空（要配嵌入模型请把用途选成 EMBEDDING）。";
        }

        var modelCode = request.ModelCode?.Trim() ?? string.Empty;
        if (modelCode.Length == 0) return "模型名不能为空（厂商侧的标识，例如 deepseek-reasoner）。";
        if (modelCode.Length > 100) return "模型名不能超过 100 个字符。";

        var displayName = request.DisplayName?.Trim() ?? string.Empty;
        if (displayName.Length == 0) return "显示名不能为空。";
        if (displayName.Length > 100) return "显示名不能超过 100 个字符。";

        if (request.ContextWindow is { } window && window is < 1000 or > 20000000)
        {
            return "上下文窗口需要在 1000–20000000 之间（留空表示未知，按保守默认处理）。";
        }

        // 上界与库里的检查约束**同源**（迁移 307：1–1000000）。厂商现在的最大输出已经到 393216，
        // 这里还卡 200000 的话，**从预设添加模型会直接失败**——边界散在三处（库约束 / 目录初值 /
        // 服务端校验），漏一处的表现就是"预设值存不进去"。改这里时先看 `CK_ASSISTANT_MODEL_MAXOUT`。
        if (request.MaxOutputTokens is { } maxOutput && maxOutput is < 1 or > 1_000_000)
        {
            return "最大输出 token 需要在 1–1000000 之间（留空表示用厂商默认）。";
        }

        if (request.DefaultTemperature is { } temperature && (temperature < 0 || temperature > 2))
        {
            return "默认温度需要在 0–2 之间（留空表示不传该参数）。";
        }

        if (request.TimeoutSeconds is { } timeout && timeout is < 10 or > 3600)
        {
            return "超时覆盖需要在 10–3600 秒之间（留空表示用供应商的默认超时）。";
        }

        if (request.InputPerMillionYuan is { } inputPrice && inputPrice < 0) return "输入单价不能为负。";
        if (request.OutputPerMillionYuan is { } outputPrice && outputPrice < 0) return "输出单价不能为负。";

        if (request.SortIdx is { } sortIdx && sortIdx is < 0 or > 9999) return "排序号需要在 0–9999 之间。";
        if (request.Remark is { Length: > 200 }) return "备注不能超过 200 个字符。";
        return null;
    }

    private static AssistantProviderWrite ToProviderWrite(AssistantProviderRequest request) => new(
        // CODE 统一小写：它要和代码里的预设目录对上，大小写不一致会让"目录里有、库里对不上"
        request.Code!.Trim().ToLowerInvariant(),
        request.DisplayName!.Trim(),
        request.BaseUrl!.Trim(),
        // 不传 = 需要密钥（与其余可空布尔字段同一口径：缺省取安全的一侧）
        request.ApiKeyRequired ?? true,
        request.TimeoutSeconds ?? 300,
        request.Enabled ?? true,
        request.SortIdx ?? 0,
        string.IsNullOrWhiteSpace(request.Remark) ? null : request.Remark.Trim());

    /// <summary>
    /// 解析用途字符串。**不认就返回 <c>null</c>**，而不是悄悄当成对话：
    /// 调用方一处要报错（校验），一处要沿用原值（写入），两种处理都不是"当成对话"。
    /// </summary>
    internal static AssistantModelKind? ParseModelKind(string? value)
    {
        var text = value?.Trim();
        if (string.IsNullOrEmpty(text)) return null;
        if (text.Equals("CHAT", StringComparison.OrdinalIgnoreCase)) return AssistantModelKind.Chat;
        if (text.Equals("EMBEDDING", StringComparison.OrdinalIgnoreCase)) return AssistantModelKind.Embedding;
        if (text.Equals("JUDGE", StringComparison.OrdinalIgnoreCase)) return AssistantModelKind.Judge;
        return null;
    }

    /// <summary>
    /// 拼写入对象。<paramref name="fallbackKind"/> 是"请求没带用途时用哪个"——
    /// 编辑时必须传**原行的用途**：缺省成对话会让一次"只改单价"的编辑把嵌入模型变成对话模型。
    /// </summary>
    private static AssistantModelWrite ToModelWrite(
        AssistantModelRequest request, int providerId,
        AssistantModelKind fallbackKind = AssistantModelKind.Chat)
    {
        var kind = ParseModelKind(request.Kind) ?? fallbackKind;
        return new(
            providerId,
            request.ModelCode!.Trim(),
            request.DisplayName!.Trim(),
            request.ContextWindow,
            request.MaxOutputTokens,
            request.DefaultTemperature,
            request.TimeoutSeconds,
            request.InputPerMillionYuan,
            request.OutputPerMillionYuan,
            // 嵌入与判官都"不支持工具调用"：与其存一个真假未定的值，不如统一为否
            kind is AssistantModelKind.Embedding or AssistantModelKind.Judge ? false : request.SupportsTools ?? true,
            request.Enabled ?? true,
            request.SortIdx ?? 0,
            string.IsNullOrWhiteSpace(request.Remark) ? null : request.Remark.Trim(),
            kind,
            kind == AssistantModelKind.Embedding ? request.Dimension : null);   // 维度只对嵌入有意义
    }

    /// <summary>未知取值一律按"在列"处理——列表查不出东西比抛 400 更难排查（与个人侧同口径）。</summary>
    internal static AssistantSessionListState ParseState(string? state) => state?.Trim().ToLowerInvariant() switch
    {
        "archived" or "only" or "onlyarchived" => AssistantSessionListState.Archived,
        "all" or "true" => AssistantSessionListState.All,
        _ => AssistantSessionListState.Active,
    };

    /// <summary>
    /// 排序列的解析：只认白名单里的名字，未知一律回落"最近活跃"。
    /// 传出去的是**枚举**，列名由仓储自己映射——调用方无法把列名拼进 SQL。
    /// </summary>
    internal static AssistantSessionSort ParseSort(string? sortBy) => sortBy?.Trim().ToLowerInvariant() switch
    {
        "title" => AssistantSessionSort.Title,
        "created" or "createdat" => AssistantSessionSort.Created,
        "messages" or "messagecount" => AssistantSessionSort.Messages,
        "tokens" or "messagetokens" => AssistantSessionSort.Tokens,
        _ => AssistantSessionSort.LastActive,
    };

    /// <summary>
    /// 行为规则段清单（ADR-046）：文本在库、可维护；锁定段是红线条款，只能读。
    /// 权限门：3105 的 <c>CanBrowse</c>（看）；改文本见下面的 PUT，要求 <c>CanSetup</c>。
    /// </summary>
    [HttpGet("prompt-segments")]
    public async Task<IActionResult> PromptSegments(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Browse, token)) return Forbid();
        var segments = await promptSegments.ListEnabledAsync(token);
        return Ok(segments.Select(segment => new
        {
            key = segment.Key,
            title = segment.Title,
            text = segment.Text,
            requiredTools = segment.RequiredTools,
            isLocked = segment.IsLocked,
            sortIdx = segment.SortIdx,
        }));
    }

    /// <summary>
    /// 改一段规则文本。**锁定段（红线）一律 409**：批核不可代签、金额不得估算这类条款
    /// 只能通过迁移改，改完要过代码评审——界面与自动调优都不能碰它们（ADR-046 §4）。
    /// </summary>
    [HttpPut("prompt-segments/{key}")]
    public async Task<IActionResult> UpdatePromptSegment(
        string key, [FromBody] PromptSegmentUpdateRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.Settings, PermissionAction.Setup, token)) return Forbid();
        if (string.IsNullOrWhiteSpace(request?.Text))
        {
            return BadRequest(ApiProblem.Create(StatusCodes.Status400BadRequest, "INVALID_ARGUMENT", "规则文本不能为空。"));
        }

        var status = await promptSegments.UpdateTextAsync(key, request.Text, userContext.UserId, token);
        return status switch
        {
            PromptSegmentUpdateStatus.Updated => Ok(new { updated = true, key }),
            PromptSegmentUpdateStatus.Locked => Conflict(ApiProblem.Create(
                StatusCodes.Status409Conflict, "PROMPT_SEGMENT_LOCKED",
                "该段是红线条款，界面不可修改；改动需走迁移与评审。")),
            _ => NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "规则段不存在。")),
        };
    }

    /// <summary>规则段文本更新请求（只允许改正文；依赖工具、锁定标记与顺序由迁移维护）。</summary>
    public sealed record PromptSegmentUpdateRequest(string? Text);

    /// <summary>跑一轮评估的请求。层留空 = 八层全跑。</summary>
    public sealed record EvalRunRequest(IReadOnlyList<string>? Layers);

    /// <summary>
    /// 可跑的评估层（八层）与中文名。权限门：3107 的 <c>CanBrowse</c>。
    ///
    /// <para>
    /// 中文名由服务端给：层与分诊是同一套业务词汇，界面再抄一份必然两边飘。
    /// </para>
    /// </summary>
    [HttpGet("eval/layers")]
    public async Task<IActionResult> EvalLayers(CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.EvalRun, PermissionAction.Browse, token)) return Forbid();
        return Ok(AssistantEvalCaseValidator.Layers.Select(layer => new
        {
            layer,
            label = AssistantEvalRunner.LayerLabel(layer),
        }));
    }

    /// <summary>
    /// 最近若干轮评估（新的在前）。权限门：3107 的 <c>CanBrowse</c>。
    /// </summary>
    [HttpGet("eval/runs")]
    public async Task<IActionResult> EvalRuns([FromQuery] int? take, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.EvalRun, PermissionAction.Browse, token)) return Forbid();
        var runs = await evalRepository.ListRunsAsync(take ?? 20, token);
        return Ok(runs.Select(RunShape));
    }

    /// <summary>
    /// 跑一轮确定性评估。权限门：3107 的 <c>CanSetup</c>（见 <see cref="PermissionModules"/> 的说明）。
    ///
    /// <para>
    /// **不调用模型**：只核"用例与当前系统有没有漂移"，因此可随时跑、零费用。
    /// 返回这一轮的抬头与逐用例结论，界面不必再拉一次详情。
    /// </para>
    /// </summary>
    [HttpPost("eval/runs")]
    public async Task<IActionResult> RunEval([FromBody] EvalRunRequest? request, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.EvalRun, PermissionAction.Setup, token)) return Forbid();

        var requested = request?.Layers?.Where(layer => !string.IsNullOrWhiteSpace(layer))
            .Select(layer => layer.Trim().ToLowerInvariant())
            .Distinct(StringComparer.Ordinal)
            .ToList() ?? [];
        var unknown = requested
            .Where(layer => !AssistantEvalCaseValidator.Layers.Contains(layer, StringComparer.Ordinal))
            .ToList();
        if (unknown.Count > 0)
        {
            return BadRequest(ApiProblem.Create(
                StatusCodes.Status400BadRequest, "INVALID_LAYER",
                $"不认识的评估层：{string.Join("、", unknown)}；可用层为 {string.Join("、", AssistantEvalCaseValidator.Layers)}。"));
        }

        var layers = requested.Count > 0 ? requested : AssistantEvalCaseValidator.Layers;
        var report = await evalRunner.RunAsync(layers, userContext.UserId, token);
        return Ok(new
        {
            run = RunShape(report.Run),
            results = report.Results.Select(ResultShape),
            byFixAt = report.FailuresByFixAt().Select(bucket => new
            {
                fixAt = bucket.FixAt,
                label = AssistantEvalRunner.FixAtLabel(bucket.FixAt),
                count = bucket.Count,
            }),
        });
    }

    /// <summary>某一轮的抬头 + 逐用例结论（失败在前）。权限门：3107 的 <c>CanBrowse</c>。</summary>
    [HttpGet("eval/runs/{runId:int}")]
    public async Task<IActionResult> EvalRun(int runId, CancellationToken token)
    {
        if (!await Can(PermissionModules.AssistantAdmin.EvalRun, PermissionAction.Browse, token)) return Forbid();
        var run = await evalRepository.GetRunAsync(runId, token);
        if (run is null)
        {
            return NotFound(ApiProblem.Create(StatusCodes.Status404NotFound, "NOT_FOUND", "评估运行不存在。"));
        }

        var results = await evalRepository.LoadResultsAsync(runId, token);
        var report = new AssistantEvalRunReport(run, results);
        return Ok(new
        {
            run = RunShape(run),
            results = results.Select(ResultShape),
            byFixAt = report.FailuresByFixAt().Select(bucket => new
            {
                fixAt = bucket.FixAt,
                label = AssistantEvalRunner.FixAtLabel(bucket.FixAt),
                count = bucket.Count,
            }),
        });
    }

    /// <summary>抬头形状。通过率只按"跑过且没被跳过"的用例算——跳过不等于通过。</summary>
    private static object RunShape(AssistantEvalRunDto run)
    {
        var evaluated = run.Passed + run.Failed;
        return new
        {
            runId = run.RunId,
            layers = run.Layers,
            runBy = run.RunBy,
            startedTime = run.StartedTime,
            finishedTime = run.FinishedTime,
            status = run.Status,
            caseTotal = run.CaseTotal,
            passed = run.Passed,
            failed = run.Failed,
            skipped = run.Skipped,
            passRate = evaluated == 0 ? (double?)null : Math.Round((double)run.Passed / evaluated, 4),
            note = run.Note,
        };
    }

    /// <summary>一条结果形状（分诊标签也由服务端给）。</summary>
    private static object ResultShape(AssistantEvalResultDto result) => new
    {
        caseId = result.CaseId,
        layer = result.Layer,
        layerLabel = AssistantEvalRunner.LayerLabel(result.Layer),
        outcome = result.Outcome,
        checkCount = result.CheckCount,
        reason = result.Reason,
        fixAt = result.FixAt,
        fixAtLabel = string.IsNullOrWhiteSpace(result.FixAt) ? null : AssistantEvalRunner.FixAtLabel(result.FixAt),
        fixSuggestion = result.FixSuggestion,
        fixPermission = result.FixPermission,
    };
}

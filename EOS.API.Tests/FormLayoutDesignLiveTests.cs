using System.Data;
using System.Text.RegularExpressions;
using EOS.API.Data;
using EOS.API.Data.Forms;
using EOS.API.Models;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace EOS.API.Tests;

/// <summary>
/// 设计态读态的真库用例：版式行与字段池构成一个划分、锁定规则命中主键与必填、
/// 套用来源只列同主表模块、设计权按用户判定。
///
/// 只读，不写库；保存与"保存即重发布"由端到端脚本 `EOS.API.Tests/FormLayoutDesignE2E.ps1` 覆盖
/// （那条路径要经过发布校验器与快照表，走真实接口更能说明问题）。
/// </summary>
[Trait("Category", "Integration")]
[Collection("live-database")]
public sealed class FormLayoutDesignLiveTests
{
    private const int ModuleId = 1405;                     // 客户订单（COP_ORDER_M / COP_ORDER_D）
    private const string MasterTable = "COP_ORDER_M";
    private const string DesignUser = "admin";

    private static readonly Lazy<string?> ConnectionString = new(ResolveConnectionString);

    private static string? ResolveConnectionString()
    {
        var env = Environment.GetEnvironmentVariable("MSSQL_ERP_CONN");
        if (!string.IsNullOrWhiteSpace(env)) return env;
        try
        {
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex", "config.toml");
            var text = File.ReadAllText(path);
            var match = Regex.Match(text, "\\[mcp_servers\\.mssql\\.env\\][\\s\\S]*?MSSQL_ERP_CONN\\s*=\\s*\"([^\"]+)\"");
            return match.Success && match.Groups[1].Value.Contains("Database=EOS.ERP")
                ? match.Groups[1].Value
                : null;
        }
        catch
        {
            return null;
        }
    }

    private static DbConnectionFactory Connections()
    {
        if (ConnectionString.Value is null)
        {
            throw new InvalidOperationException("真库集成测试需要 MSSQL_ERP_CONN；未配置即失败（无连接跳过≠已验证）。");
        }
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:ErpDatabase"] = ConnectionString.Value,
            })
            .Build();
        return new DbConnectionFactory(config);
    }

    /// <summary>
    /// 该表在 FIELDS 里被标记为"不显示"（IS_VISIBLE=0）的字段：运行态一律不渲染
    /// （FormFieldSelector 剔除，版式也变不出来），因此不该进字段池。
    /// </summary>
    private static async Task<HashSet<string>> ReadInvisibleFieldKeysAsync(
        DbConnectionFactory connections, string table, CancellationToken token)
    {
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(
            "SELECT LTRIM(RTRIM(F_ID)) FROM dbo.FIELDS WITH (NOLOCK) WHERE LTRIM(RTRIM(T_ID))=@Table AND COALESCE(IS_VISIBLE,1)=0;",
            connection);
        command.Parameters.Add("@Table", SqlDbType.NVarChar, 100).Value = table;
        await using var reader = await command.ExecuteReaderAsync(token);
        var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (await reader.ReadAsync(token))
        {
            keys.Add(reader.GetString(0));
        }
        return keys;
    }

    /// <summary>
    /// 取一次选择器侧的设计态字段池候选（模拟前端传参：`exclude` = 草稿里显示中的字段键）；
    /// 候选必须能在一页取全，否则分页会让断言失真。
    /// </summary>
    private static async Task<HashSet<string>> QueryDesignerPoolAsync(
        ChooserRepository repository, string table, IReadOnlyList<string> exclude, CancellationToken token)
    {
        var result = await repository.QueryAsync(
            new UnifiedChooserQueryRequest(
                "form-designer.fields",
                new Dictionary<string, string>
                {
                    ["moduleId"] = ModuleId.ToString(),
                    ["table"] = table,
                    ["exclude"] = string.Join(',', exclude),
                },
                PageSize: 100),
            token);
        Assert.NotNull(result);
        Assert.Equal(result!.Total, result.Rows.Count);
        return result.Rows.Select(row => row["F_ID"] as string ?? string.Empty)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
    }

    /// <summary>读态用例只碰读路径，快照服务不参与（保存路径由端到端脚本覆盖）。</summary>
    private static FormLayoutRepository Repository(DbConnectionFactory connections)
        => new(connections, new WorkbenchDirtyMarker(connections), null!, new WorkbenchIdempotency(), null!,
            new WorkbenchDefinitionProvider(connections, NullLogger<WorkbenchDefinitionProvider>.Instance),
            NullLogger<FormLayoutRepository>.Instance);

    private static ModuleRights AllVisibleRights() => new(
        CanBrowse: true, CanViewCost: true, CanViewSecrecy: true, CanSetup: true,
        DeniedMasterFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DeniedDetailFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        CanAddNew: true, CanEdit: true, CanDelete: true, CanApprove: true, CanDeapprove: true,
        CanEndCase: true, CanUnEndCase: true, CanFileView: true, CanFileUpda: true, CanFileEdit: true,
        CanFileDele: true,
        DenyNewMasterFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DenyNewDetailFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DenyModiMasterFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DenyModiDetailFields: new HashSet<string>(StringComparer.OrdinalIgnoreCase),
        DataFilter: string.Empty, ExecuteTag: "Z");

    [Fact]
    public async Task DesignState_PartitionsRegisteredFieldsBetweenLayoutAndPool()
    {
        var repository = Repository(Connections());

        var state = await repository.ReadDesignStateAsync(ModuleId, AllVisibleRights(), CancellationToken.None);

        Assert.NotNull(state);
        Assert.Equal(MasterTable, state!.MasterTable);
        Assert.NotNull(state.DetailTable);
        // 一行几列只看页签（模块级那层已随迁移 322 删除）
        Assert.All(state.Tabs, tab => Assert.InRange(
            tab.Columns ?? FormLayoutDerivation.DefaultColumns,
            FormLayoutDerivation.MinColumns, FormLayoutDerivation.MaxColumns));
        Assert.Contains(state.Tabs, tab => tab.No == 1);
        Assert.NotEmpty(state.Master.Layout);
        Assert.Empty(state.Master.Pool);          // 零配置：推导默认即"全部已排"

        var layoutKeys = state.Master.Layout.Select(row => row.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        Assert.All(state.Master.Layout, row => Assert.False(string.IsNullOrWhiteSpace(row.Label)));
        // 跨度上限按**该行所属页签**的列数判（模块级那层已随迁移 322 删除，只剩页签这一处真源）
        Assert.All(state.Master.Layout, row =>
        {
            var tab = state.Tabs.FirstOrDefault(item => item.No == row.TabNo);
            Assert.InRange(row.Span, 1, tab?.Columns ?? FormLayoutDerivation.DefaultColumns);
        });
        Assert.All(state.Master.Layout, row => Assert.InRange(row.RowSpan, 1, FormLayoutDerivation.MaxRowSpan));
        // 版式行不允许重复字段（主键约束），这里再钉一次读取侧不重不漏
        Assert.Equal(layoutKeys.Count, state.Master.Layout.Count);
    }

    /// <summary>
    /// 字段池的三条口径（设计态池）：
    /// ① 明细已隐藏的列里，**可显示**（IS_VISIBLE=1）的仍留在池里——设计态明细表头不显示隐藏列，
    ///    字段池是把它选回来的唯一入口；
    /// ② 标记为"不显示"（IS_VISIBLE=0）的字段两侧都不进池：运行态一律不渲染它们，排进版式也无效；
    /// ③ 主表隐藏字段仍画在画布上（带删除线），算"已排进表单"，不进池。
    /// </summary>
    [Fact]
    public async Task HiddenRows_BelongToDetailPoolOnly()
    {
        var connections = Connections();
        var token = CancellationToken.None;
        var state = await Repository(connections).ReadDesignStateAsync(ModuleId, AllVisibleRights(), token);

        Assert.NotNull(state);
        var invisibleDetail = await ReadInvisibleFieldKeysAsync(connections, state!.DetailTable!, token);
        var invisibleMaster = await ReadInvisibleFieldKeysAsync(connections, state.MasterTable, token);
        // 前提：本模块明细确有不可见字段（数据变了就该换模块，而不是让本用例悄悄空转）
        Assert.NotEmpty(invisibleDetail);

        var detailPool = state.Detail.Pool.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var masterPool = state.Master.Pool.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);

        Assert.All(state.Detail.Layout.Where(row => row.Hidden && !invisibleDetail.Contains(row.Key)),
            row => Assert.Contains(row.Key, detailPool));
        Assert.All(invisibleDetail, key => Assert.DoesNotContain(key, detailPool));
        Assert.All(invisibleMaster, key => Assert.DoesNotContain(key, masterPool));
        Assert.All(state.Master.Layout.Where(row => row.Hidden), row => Assert.DoesNotContain(row.Key, masterPool));
    }

    /// <summary>
    /// 选择器侧的设计态字段池（form-designer.fields）：候选 = 该表可排字段 − `args.exclude`（草稿里显示中的字段），
    /// 并恒不含标记为"不显示"的字段（IS_VISIBLE=0，运行态一律不渲染，排进版式也没用）。
    ///
    /// 判据必须落在**调用方给的草稿口径**上，库里的版式行不参与：否则刚移出表单的字段会被当成仍在表单里
    /// 而排除掉（该表其余字段都已排进版式时选择器整屏空、字段放不回去），而草稿里刚加入的字段又会被重复列出。
    /// </summary>
    [Fact]
    public async Task DesignerFieldPool_FollowsTheDraftExcludeList()
    {
        var connections = Connections();
        var token = CancellationToken.None;
        var state = await Repository(connections).ReadDesignStateAsync(ModuleId, AllVisibleRights(), token);
        Assert.NotNull(state);

        var repository = new ChooserRepository(connections, NullLogger<ChooserRepository>.Instance);
        var placedMaster = state!.Master.Layout.Where(row => !row.Hidden).Select(row => row.Key).ToList();
        Assert.NotEmpty(placedMaster);

        // 草稿里这些字段都显示中 → 全排除：本模块主表字段已全部排进版式，候选因此为空（界面只能提示"都已在表单里"）
        Assert.Empty(await QueryDesignerPoolAsync(repository, "master", placedMaster, token));

        // 其中一个刚被移出表单（不再排除它）：它必须回到候选里，否则界面上放不回去
        var removed = placedMaster[0];
        var afterRemoval = await QueryDesignerPoolAsync(
            repository, "master", placedMaster.Where(key => key != removed).ToList(), token);
        Assert.Contains(removed, afterRemoval);
        Assert.DoesNotContain(placedMaster[1], afterRemoval);

        // 不排除任何字段时，版式里显示中的列照常出现在候选里——排除项只由调用方的草稿决定
        var masterCandidates = await QueryDesignerPoolAsync(repository, "master", [], token);
        var detailCandidates = await QueryDesignerPoolAsync(repository, "detail", [], token);
        Assert.All(state.Master.Layout.Where(row => !row.Hidden), row => Assert.Contains(row.Key, masterCandidates));
        Assert.All(state.Detail.Layout.Where(row => !row.Hidden), row => Assert.Contains(row.Key, detailCandidates));

        // 不显示字段两侧都不进候选（与是否排除无关）
        var invisibleMaster = await ReadInvisibleFieldKeysAsync(connections, state.MasterTable, token);
        var invisibleDetail = await ReadInvisibleFieldKeysAsync(connections, state.DetailTable!, token);
        Assert.NotEmpty(invisibleDetail);
        Assert.All(invisibleMaster, key => Assert.DoesNotContain(key, masterCandidates));
        Assert.All(invisibleDetail, key => Assert.DoesNotContain(key, detailCandidates));
    }

    [Fact]
    public async Task DesignState_LocksPrimaryKeyAndUserFillableRequiredFields()
    {
        var repository = Repository(Connections());

        var state = await repository.ReadDesignStateAsync(ModuleId, AllVisibleRights(), CancellationToken.None);

        var primary = state!.Master.Layout.Where(row => row.IsPrimaryKey).ToList();
        Assert.NotEmpty(primary);
        Assert.All(primary, row =>
        {
            Assert.True(row.Locked);
            Assert.Equal("主键列，始终显示", row.LockReason);
        });

        var required = state.Master.Layout.Where(row => row.Locked && !row.IsPrimaryKey).ToList();
        Assert.NotEmpty(required);
        Assert.All(required, row => Assert.False(string.IsNullOrWhiteSpace(row.LockReason)));

        // 生命周期字段不是"用户可填的必填"，也不再参与版式：它们从画布行/字段池剥离，
        // 只作为固定区字段下发（设计器在画布下方预览）。
        Assert.DoesNotContain(state.Master.Layout, row => row.Key is "CREATED_BY" or "MODIFIED_BY");
        Assert.Contains(state.SystemFields!, field => field.Key is "CREATED_BY" or "MODIFIED_BY");
    }

    [Fact]
    public async Task Templates_ListOnlyModulesSharingTheSameMasterTable()
    {
        var repository = Repository(Connections());

        var templates = await repository.ReadTemplatesAsync(ModuleId, CancellationToken.None);

        var expected = await ReadSameMasterModulesAsync();
        Assert.Equal(expected, templates.Select(template => template.ModuleId).OrderBy(id => id).ToArray());
        Assert.All(templates, template => Assert.Equal(MasterTable, template.MasterTable));
    }

    [Fact]
    public async Task CanDesign_FollowsTheDesignPermissionBit()
    {
        var repository = Repository(Connections());

        Assert.True(await repository.CanDesignAsync(DesignUser, ModuleId, CancellationToken.None));
        Assert.False(await repository.CanDesignAsync("__no_such_user__", ModuleId, CancellationToken.None));
    }

    private static async Task<int[]> ReadSameMasterModulesAsync()
    {
        await using var connection = Connections().Create();
        await connection.OpenAsync();
        await using var command = new Microsoft.Data.SqlClient.SqlCommand(
            "SELECT M_IDX FROM dbo.MODULES WHERE LTRIM(RTRIM(ISNULL(MASTER_TABLE,''))) = @Table AND M_IDX <> @ModuleId ORDER BY M_IDX;",
            connection);
        command.Parameters.Add("@Table", System.Data.SqlDbType.VarChar, 100).Value = MasterTable;
        command.Parameters.Add("@ModuleId", System.Data.SqlDbType.Int).Value = ModuleId;
        await using var reader = await command.ExecuteReaderAsync();
        var ids = new List<int>();
        while (await reader.ReadAsync())
        {
            ids.Add(reader.GetInt32(0));
        }
        return ids.OrderBy(id => id).ToArray();
    }
}

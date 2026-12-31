using System.Data;
using EOS.API.Data.Metadata;
using EOS.API.Data.Query;
using EOS.API.Models;
using Microsoft.Data.SqlClient;

using EOS.API.Telemetry;

namespace EOS.API.Data;

/// <summary>
/// 通用查询中心：
/// 检索面来自 MODULES.SEARCH_1/SEARCH_2（标记为可搜主表 / 副表的业务模块）——
/// 按模块提供可搜索表，字段 + 值（或关键字）受控查询，结果元数据网格。
/// 动态标识符全部来自服务端元数据（FIELDS + sys.columns），值参数化。
///
/// 可见性与统一工作台**同一真源**：
/// - 模块清单 = 检索位 ∩ 当前用户可浏览模块（判定复用 <see cref="NavigationRepository"/>，
///   不在这里另写一套权限 SQL）；
/// - 行范围由 <see cref="WorkbenchScopeFilter"/> 落地（模块 FILTER + DATA_FILTER + EXEC_TAG），
///   明细表经主表关联键推导——用户在查询中心看到的行，不多于他在该模块列表里能看到的。
/// </summary>
public sealed class SearchCenterRepository(
    DbConnectionFactory connections,
    NavigationRepository navigation,
    WorkbenchScopeFilter scopeFilter,
    ILogger<SearchCenterRepository> logger)
{

    public async Task<IReadOnlyList<SearchableModule>> GetModulesAsync(string userId, CancellationToken token)
    {
        await using var connection=connections.Create();
        await connection.OpenAsync(token);
        // MASTER_TABLE 在库内可空：直接 GetString 读 NULL 列会抛 SqlNullValueException，
        // 把"启用了通用查询但没配主表"的一个模块放大成整个模块清单 500——必须兜住 NULL。
        // （菜单保存已保证"无主表则 SEARCH_1/2 落 0"，这里兜的是直写库/历史数据。）
        const string sql="""
            SELECT M_IDX,LTRIM(RTRIM(M_DESC)),LTRIM(RTRIM(ISNULL(MASTER_TABLE,''))),
                   ISNULL((SELECT TOP 1 LTRIM(RTRIM(T_ID)) FROM dbo.MODULE_DETAIL_TABLES WITH (NOLOCK)
                           WHERE M_IDX=MODULES.M_IDX ORDER BY SORT_NO,T_ID), N''),
                   COALESCE(SEARCH_1,0),COALESCE(SEARCH_2,0)
            FROM dbo.MODULES WITH (NOLOCK)
            WHERE COALESCE(SEARCH_1,0)=1 OR COALESCE(SEARCH_2,0)=1
            ORDER BY M_IDX;
            """;
        await using var command=new SqlCommand(sql,connection);
        var result=new List<SearchableModule>();
        await using(var reader=await command.ExecuteReaderAsync(token))
        {
            while(await reader.ReadAsync(token))
                result.Add(new SearchableModule(reader.GetInt32(0),reader.GetString(1),reader.GetString(2),
                    reader.GetString(3).Length>0?reader.GetString(3):null,
                    reader.GetInt32(4)==1,reader.GetInt32(5)==1));
        }
        // 检索位只说明"这个模块可被检索"，能不能看还要过模块权限：同一用户在别处的可见性，
        // 不能因为在查询中心换了入口就放宽。
        var browsable=(await navigation.GetForUserAsync(userId,token)).Select(module=>module.Id).ToHashSet();
        return result.Where(module=>browsable.Contains(module.ModuleId)).ToList();
    }

    public async Task<SearchDefinition?> GetDefinitionAsync(
        WorkbenchDefinition workbench,
        string table,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedFields,
        CancellationToken token)
    {
        if(!WorkbenchSql.Identifier.IsMatch(table))return null;
        await using var connection=connections.Create();
        await connection.OpenAsync(token);
        // 检索位是"这个模块准不准被检索"的唯一开关：调用方绕过 /modules 直接 POST 也要校验。
        const string moduleSql="""
            SELECT COALESCE(SEARCH_1,0),COALESCE(SEARCH_2,0)
            FROM dbo.MODULES WITH (NOLOCK) WHERE M_IDX=@ModuleId;
            """;
        await using var moduleCommand=new SqlCommand(moduleSql,connection);
        moduleCommand.Parameters.Add("@ModuleId",SqlDbType.Int).Value=workbench.ModuleId;
        var search1=false;
        var search2=false;
        await using(var reader=await moduleCommand.ExecuteReaderAsync(token))
        {
            if(!await reader.ReadAsync(token))return null;
            search1=reader.GetInt32(0)==1;
            search2=reader.GetInt32(1)==1;
        }
        var isMaster=table.Equals(workbench.MasterTable,StringComparison.OrdinalIgnoreCase);
        var detailMeta = WorkbenchCommandHandler.EffectiveDetailTables(workbench)
            .FirstOrDefault(item => item.TableId.Equals(table, StringComparison.OrdinalIgnoreCase));
        var isDetail=detailMeta is not null;
        if(!isMaster&&!isDetail)return null;
        if(isMaster&&!search1)return null;
        if(isDetail&&!search2)return null;
        // 显示列**直接用工作台装配好的字段**：顺序、个人列宽（`SYS_USER_COLUMN.F_WIDTH`）、
        // 对齐、显示格式都在 builder 里叠加过，查询中心不再自己读 FIELDS 拼一套。
        // 可搜字段仍用 FIELDS 全集（含被隐藏的列），否则「结果列」里没法把它们加回来。
        var metas=(await ReadFieldsAsync(connection,table,canViewCost,canViewSecrecy,deniedFields,token))
            .ToDictionary(field=>field.Key,StringComparer.OrdinalIgnoreCase);
        var displayFields = isMaster ? workbench.MasterFields : detailMeta!.Fields ?? [];
        var display=displayFields
            .Where(field=>!field.IsVirtual&&metas.ContainsKey(field.Key))
            .Select(field=>new SearchField(field.Key,field.Label,field.DataType,
                field.Width,field.Align,field.HeaderAlign,field.Format,
                metas[field.Key].NumericRole,
                field.PhysicalDataType ?? metas[field.Key].PhysicalDataType))
            .ToList();
        var pkOrder=isMaster
            ?workbench.MasterPkOrder
            :await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection,null,table,token);
        return new SearchDefinition(workbench.ModuleId,workbench.Title,table,
            metas.Values.ToList(),display,pkOrder,workbench.MasterPkOrder);
    }

    public async Task<SearchQueryResult> QueryAsync(
        SearchDefinition definition,
        WorkbenchDefinition workbench,
        string? dataFilter,
        SearchQueryRequest request,
        int page,
        int pageSize,
        CancellationToken token)
    {
        using var timing = DbTimingCollector.Instance.Measure();
        page=Math.Max(1,page);
        pageSize=PageWindow.NormalizePageSize(pageSize);
        await using var connection=connections.Create();
        await connection.OpenAsync(token);
        var predicates=new List<string>();
        var command=new SqlCommand();
        command.Connection=connection;
        // 行范围与统一工作台同源：查主表走 ApplyScope，查明细走 ApplyDetailScope（主表关联键 EXISTS）。
        // 先加范围再加用户条件，保证范围谓词不会被调用方参数名或空条件挤掉。
        var isDetail=!string.Equals(definition.Table,workbench.MasterTable,StringComparison.OrdinalIgnoreCase);
        // 条件/关键字/排序的字段白名单与统一工作台同一份：明细查明细字段，主表查主表字段。
        var tableFields=isDetail
            ? WorkbenchCommandHandler.EffectiveDetailTables(workbench)
                .FirstOrDefault(item => item.TableId.Equals(definition.Table, StringComparison.OrdinalIgnoreCase))
                ?.Fields ?? []
            : workbench.MasterFields;
        if(isDetail)
        {
            var keyColumns=await WorkbenchSql.ResolveDetailKeyColumnsAsync(connection,workbench,definition.Table,token);
            scopeFilter.ApplyDetailScope(workbench,dataFilter,definition.Table,keyColumns,predicates,command);
        }
        else
        {
            scopeFilter.ApplyScope(workbench,dataFilter,null,null,predicates,command);
        }
        if(request.Conditions is { Count: > 0 })
        {
            // 条件解析复用工作台的那一份（字段白名单 / 虚拟字段 / 可查询性 / 算子统一），不另写。
            WorkbenchQueryComposer.AddQueryPredicates(new WorkbenchQuery(request.Conditions),tableFields,predicates,command);
        }
        if(!string.IsNullOrWhiteSpace(request.Keyword))
        {
            WorkbenchQueryComposer.AddKeywordPredicates(request.Keyword,tableFields,predicates,command);
        }
        var where=predicates.Count>0?" WHERE "+string.Join(" AND ",predicates):"";
        var selected=definition.Columns.Take(40).Select(column=>column.Key).ToList();
        if(isDetail)
        {
            // 明细结果要能定位回所属单据：把主表主键列并入投影（仅当明细表物理存在该列）。
            var physical=await WorkbenchSql.GetPhysicalColumnsAsync(connection,null,definition.Table,token);
            foreach(var key in definition.MasterPkOrder)
            {
                if(physical.Contains(key)&&!selected.Contains(key,StringComparer.OrdinalIgnoreCase))
                {
                    selected.Add(key);
                }
            }
        }
        if(selected.Count==0)return new([],0,page,pageSize);
        var order=ResolveOrder(definition,workbench,tableFields,isDetail,request);
        command.CommandText=$"""
            SELECT COUNT_BIG(1) FROM dbo.[{definition.Table}] WITH (NOLOCK){where};
            SELECT {string.Join(',',selected.Select(column=>$"[{column}]"))} FROM dbo.[{definition.Table}] WITH (NOLOCK){where}
            ORDER BY {order} OFFSET @Offset ROWS FETCH NEXT @PageSize ROWS ONLY;
            """;
        command.Parameters.Add("@Offset",SqlDbType.Int).Value=PageWindow.ResolveOffset(page,pageSize);
        command.Parameters.Add("@PageSize",SqlDbType.Int).Value=pageSize;
        await using var reader=await command.ExecuteReaderAsync(token);
        await reader.ReadAsync(token);
        var total=Convert.ToInt32(reader.GetInt64(0));
        await reader.NextResultAsync(token);
        var rows=new List<Dictionary<string,object?>>();
        while(await reader.ReadAsync(token))
        {
            var row=new Dictionary<string,object?>(StringComparer.OrdinalIgnoreCase);
            for(var i=0;i<reader.FieldCount;i++)row[reader.GetName(i)]=reader.IsDBNull(i)?null:reader.GetValue(i);
            rows.Add(row);
        }
        logger.LogDebug("通用查询 module={ModuleId} table={Table} total={Total}",definition.ModuleId,definition.Table,total);
        return new SearchQueryResult(rows,total,page,pageSize);
    }

    /// <summary>
    /// 排序：优先用调用方给的字段（经工作台同一份白名单与去重校验）；
    /// 字段无效或该表没有可用主键时回退到当前表主键，保证永远有确定顺序（否则分页会跳行）。
    /// </summary>
    private static string ResolveOrder(
        SearchDefinition definition,
        WorkbenchDefinition workbench,
        IReadOnlyList<WorkbenchField> tableFields,
        bool isDetail,
        SearchQueryRequest request)
    {
        try
        {
            var order=WorkbenchQueryComposer.ResolveOrder(workbench,tableFields,tableFields,isDetail,
                request.SortFields,request.SortDirections);
            if(!string.IsNullOrWhiteSpace(order))return order;
        }
        catch(ArgumentException)
        {
            // 排序字段不在白名单里：按"没有指定排序"处理，不把整个查询打成失败。
        }
        if(definition.PkOrder.Count>0)
        {
            return string.Join(',',definition.PkOrder.Select(pk=>$"[{pk}]"));
        }
        return string.Join(',',definition.Columns.Take(1).Select(column=>$"[{column.Key}]"));
    }

    private static async Task<IReadOnlyList<SearchField>> ReadFieldsAsync(
        SqlConnection connection,
        string table,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedFields,
        CancellationToken token)
    {
        // 可搜字段用 FIELDS 全集（含被隐藏的列），但仍是物理列、非虚拟列；
        // 成本/保密/禁止字段的过滤与打印、权限矩阵共用同一处判定。
        var fields = await FieldMetadataReader.ReadAsync(connection, table, new FieldMetadataReader.FieldReadOptions
        {
            DropVirtual = true,
            PhysicalOnly = true,
            CanViewCost = canViewCost,
            CanViewSecrecy = canViewSecrecy,
            DeniedFields = deniedFields,
        }, token);
        return fields
            .Select(field => new SearchField(field.Key, field.Label, field.DataType,
                field.DisplayLength, field.Align, field.HeaderAlign, field.DisplayFormat, field.NumericRole, field.PhysicalDataType))
            .ToList();
    }

}

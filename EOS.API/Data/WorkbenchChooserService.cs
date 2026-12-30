using System.Data;
using EOS.API.Data.Metadata;
using EOS.API.Data.Query;
using EOS.API.Models;
using EOS.API.Telemetry;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data;

/// <summary>
/// Resolves chooser data sources and option rows for form field pickers. Applies data
/// scope and structured filter conditions, resolves virtual return columns through the
/// controlled resolver, and reads paged rows with whitelisted sorting.
/// </summary>
public sealed class WorkbenchChooserService(
    DbConnectionFactory connections,
    WorkbenchScopeFilter scopeFilter,
    ILogger<WorkbenchChooserService> logger)
{




    /// <summary>
    /// 选择器数据源：表名与来源定义来自服务端 FIELD_DATASOURCE（客户端仅传字段 key + serialNo），
    /// 显示列按权限过滤（成本/保密/禁止查看），DATA_FILTER 受限解析可应用时应用，
    /// FILTER_STRUCT 经受控编译器参数化；任一无法安全编译即返回空列表（不泄漏数据，fail-closed）。
    /// </summary>
    public async Task<FormChooserResult?> GetChooserOptionsAsync(
        string table,
        string? keyword,
        string? filterField,
        IReadOnlyList<ChooserReturnItem>? returnItems,
        IReadOnlyDictionary<string, string>? masterValues,
        IReadOnlyDictionary<string, string>? detailValues,
        IReadOnlyList<UnifiedChooserCondition>? conditions,
        bool canViewCost,
        bool canViewSecrecy,
        IReadOnlySet<string> deniedFields,
        string? dataFilter,
        ChooserFilterStruct? filterStruct,
        string? sortField,
        string? sortDirection,
        int page,
        int pageSize,
        string? execTag,
        int? scopeModuleId,
        int formModuleId,
        string userId,
        CancellationToken token)
    {
        using var timing = DbTimingCollector.Instance.Measure();
        if(!WorkbenchSql.Identifier.IsMatch(table))return null;
        await using var connection=connections.Create(); await connection.OpenAsync(token);
        var all=await ReadChooserColumnRows(connection,table,userId,token);
        if(all.Count==0)return null;
        // 显示列优先级：用户按表偏好（SYS_USER_COLUMN，T_ID=T_ID_R=源表）→ 系统默认列（SYS_DEFAULT_COLUMN）
        // → 无配置时沿用全部可见字段（与迁移前一致）。不可见/成本/保密/禁看列仍留在解析白名单里。
        var hasUserConfig = all.Any(row => row.SelectedByUser);
        var hasDefaultConfig = all.Any(row => row.SelectedByDefault);
        var displayRows = all.Where(row => hasUserConfig ? row.SelectedByUser : !hasDefaultConfig || row.SelectedByDefault).ToList();
        if (hasUserConfig)
            displayRows = displayRows.OrderBy(row => row.UserOrderIndex ?? row.OrderIndex).ToList();
        var allowedFields=all.Select(row=>row.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var columnTypes=all.ToDictionary(row=>row.Key,row=>row.DataType,StringComparer.OrdinalIgnoreCase);
        logger.LogDebug("选择器过滤 table={Table} filter={Filter}", table, filterStruct is null ? null : filterStruct.ToJson());
        // Data scope: module FILTER (only when source table matches module master table)
        // + DATA_FILTER + EXEC_TAG, combined with the chooser's own FILTER_STRUCT.
        // If any component cannot be safely compiled, returns empty (fail-closed).
        string? moduleFilter = null;
        string? moduleMasterTable = null;
        if (scopeModuleId is int scopeId)
        {
            const string moduleSql = "SELECT LTRIM(RTRIM(ISNULL(FILTER,''))),LTRIM(RTRIM(ISNULL(MASTER_TABLE,''))) FROM dbo.MODULES WITH (NOLOCK) WHERE M_IDX=@ModuleId;";
            await using var moduleCommand = new SqlCommand(moduleSql, connection);
            moduleCommand.Parameters.Add("@ModuleId", SqlDbType.Int).Value = scopeId;
            await using var moduleReader = await moduleCommand.ExecuteReaderAsync(token);
            if (await moduleReader.ReadAsync(token))
            {
                moduleFilter = moduleReader.GetString(0);
                moduleMasterTable = moduleReader.GetString(1);
            }
        }
        if (!scopeFilter.TryBuildChooserScopePredicate(table, moduleFilter, moduleMasterTable, dataFilter, execTag,
                allowedFields, out var basePredicate, out var baseParameters))
        {
            logger.LogWarning("选择器数据范围无法构建（fail-closed）table={Table} module={Module}", table, scopeModuleId);
            return new FormChooserResult([], [], 0);
        }
        var scopeParameters = new List<object>(baseParameters);
        string? scopePredicate = string.IsNullOrWhiteSpace(basePredicate) ? null : basePredicate;
        var joins = new List<string>();
        // 过滤条件 JOIN 段实际拼进去的别名：虚拟列解析随后拼同一个 FROM，重复别名会让 SQL 报错
        IReadOnlySet<string> filterJoinAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (filterStruct is null)
        {
            // FILTER_STRUCT=NULL means the condition is pending migration; fail-closed empty,
            // so "unconditional" and "pending rebuild" are not conflated
            logger.LogWarning("选择器过滤条件待重建（FILTER_STRUCT 为空）table={Table}", table);
            return new FormChooserResult([], [], 0);
        }
        if (filterStruct is not null && filterStruct.Items.Count > 0)
        {
            // Cross-table JOIN whitelist from TABLES.QUERY_RELATION (controlled resolution, in-process cache)
            var catalog = await ChooserJoinCatalog.GetAsync(connection, table, token);
            if (catalog.Error is not null)
            {
                logger.LogWarning("选择器跨表目录解析失败（fail-closed）table={Table} error={Error}", table, catalog.Error);
                return new FormChooserResult([], [], 0);
            }
            var compiled = ChooserFilterCompiler.Compile(filterStruct, table, catalog.Aliases, columnTypes);
            if (compiled is null)
            {
                logger.LogWarning("选择器过滤无法编译 table={Table} filter={Filter}", table, filterStruct.ToJson());
                return new FormChooserResult([], [], 0);
            }
            // 裸字段必须在源表可解析字段集内（跨表字段走 JOIN 白名单 + 物理列校验）
            var bareFields = new List<string>();
            CollectBareFields(filterStruct, bareFields);
            foreach (var field in bareFields)
            {
                if (!allowedFields.Contains(field))
                {
                    logger.LogWarning("选择器过滤字段不在白名单 table={Table} field={Field}", table, field);
                    return new FormChooserResult([], [], 0);
                }
            }
            if (!await ValidateChooserForeignColumnsAsync(connection, catalog, compiled.ForeignColumns, token))
            {
                logger.LogWarning("选择器 JOIN 校验失败 table={Table} filter={Filter}", table, filterStruct.ToJson());
                return new FormChooserResult([], [], 0);
            }
            // 运行期模板绑定（{m.X}/{d.X}/{module}）→ SqlParameter；@cfN 重编号为 @df{offset+N} 与作用域参数连续
            var boundParameters = compiled.Parameters
                .Select(parameter => (object)ChooserFilterCompiler.BindRuntimeValue(parameter, masterValues, detailValues, formModuleId))
                .ToList();
            var renumbered = RenumberChooserParameters(compiled.Predicate, scopeParameters.Count);
            scopePredicate = scopePredicate is null
                ? renumbered
                : $"({scopePredicate}) AND ({renumbered})";
            scopeParameters.AddRange(boundParameters);
            if (compiled.Joins.Count > 0)
            {
                var joinClause = ChooserJoinCatalog.BuildJoinClause(catalog, compiled.Joins, out filterJoinAliases);
                if (joinClause is null)
                {
                    logger.LogWarning("选择器 JOIN 重建失败（fail-closed）table={Table}", table);
                    return new FormChooserResult([], [], 0);
                }
                joins.Add(joinClause);
            }
        }
        // 显示列：回填映射列优先（保证主键/名称可见），其余按用户/默认列序；
        // 回填映射里被用户隐藏的列不展示，但仍在回填查询里取数（行对象带键）。
        var returnColumns=(returnItems ?? [])
            .Select(pair=>pair.Column.Trim())
            .Where(column=>WorkbenchSql.Identifier.IsMatch(column))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var preferred = returnColumns
            .Select(column => column.Trim())
            .Where(column => all.Any(row => row.Key.Equals(column,StringComparison.OrdinalIgnoreCase)))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var selected=ChooserColumnSelector.Select(displayRows,canViewCost,canViewSecrecy,deniedFields,max: all.Count)
            .ToList();
        if (selected.Count == 0)
        {
            // 所有列都被隐藏时兜底：主键 + 一个可见业务列，避免选择器无列可看
            var visibleAllowed = all
                .Where(row => row.IsVisible && (!row.IsCost || canViewCost) && (!row.IsSecrecy || canViewSecrecy) && !deniedFields.Contains(row.Key))
                .ToList();
            var fallbackRows = visibleAllowed.Where(row => row.IsPrimaryKey).Take(1)
                .Concat(visibleAllowed.Where(row => !row.IsPrimaryKey).Take(1))
                .ToList();
            if (fallbackRows.Count == 0) fallbackRows = visibleAllowed.Take(2).ToList();
            selected = ChooserColumnSelector.Select(fallbackRows, canViewCost, canViewSecrecy, deniedFields, max: all.Count).ToList();
        }
        var columns=preferred
            .Select(key=>selected.FirstOrDefault(column=>column.Key.Equals(key,StringComparison.OrdinalIgnoreCase)))
            .OfType<FormChooserColumn>()
            .Concat(selected
                .Where(column=>!preferred.Any(key=>key.Equals(column.Key,StringComparison.OrdinalIgnoreCase))))
            .Take(30)
            .ToList();
        if(columns.Count==0)return new FormChooserResult([],[],0);
        // 回填映射中未展示但物理存在的列：只进 SQL 取数，不进显示的 columns 列表
        var hiddenReturnColumns = returnColumns
            .Where(column => all.Any(row => row.Key.Equals(column, StringComparison.OrdinalIgnoreCase)
                && (!row.IsCost || canViewCost) && (!row.IsSecrecy || canViewSecrecy) && !deniedFields.Contains(row.Key)))
            .Where(column => !columns.Any(existing => existing.Key.Equals(column, StringComparison.OrdinalIgnoreCase)))
            .Select(column => all.First(row => row.Key.Equals(column, StringComparison.OrdinalIgnoreCase)))
            .GroupBy(row => row.Key, StringComparer.OrdinalIgnoreCase)
            .Select(group => new FormChooserColumn(group.First().Key, group.First().Label, group.First().DataType, group.First().DisplayFormat))
            .ToList();
        // Virtual columns referenced by the return mapping (e.g. CLIENT.SALES_NAME=SYS_EMPLOYEE.EMP_NAME)
        // or needed by keyword/filter search are resolved through the controlled VirtualColumnResolver
        // (QUERY_RELATION whitelist JOIN). Only return-mapping columns are added to display columns;
        // search-only virtual fields contribute JOIN + LIKE expression only.
        string? virtualSelect=null;
        string? virtualJoin=null;
        var missingColumns=returnColumns
            .Where(column=>!all.Any(row=>row.Key.Equals(column,StringComparison.OrdinalIgnoreCase)))
            .ToList();
        var needsVirtualSearch = !string.IsNullOrWhiteSpace(keyword) || !string.IsNullOrWhiteSpace(filterField);
        var virtualFields=missingColumns.Count>0
            ? (await ReadChooserVirtualFieldsAsync(connection,table,missingColumns,token)).ToList()
            : new List<WorkbenchField>();
        if (needsVirtualSearch)
        {
            var existingVirtualKeys = virtualFields.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var field in await ReadAllTextVirtualFieldsAsync(connection, table, token))
            {
                if (existingVirtualKeys.Add(field.Key)) virtualFields.Add(field);
            }
        }
        var resolvedVirtualKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var virtualExpressions = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (virtualFields.Count > 0)
        {
            var resolution=await new VirtualColumnResolver(connection).ResolveAsync(table,virtualFields,token,alreadyJoined:filterJoinAliases);
            if(resolution.ResolvedKeys.Count>0)
            {
                virtualJoin=resolution.JoinFragment;
                for (var index = 0; index < resolution.ResolvedKeys.Count && index < resolution.SelectFragments.Count; index++)
                {
                    var key = resolution.ResolvedKeys[index];
                    var fragment = resolution.SelectFragments[index];
                    var aliasSuffix = " AS [" + key + "]";
                    var expression = fragment.EndsWith(aliasSuffix, StringComparison.OrdinalIgnoreCase)
                        ? fragment[..^aliasSuffix.Length] : fragment;
                    if (WorkbenchSql.Identifier.IsMatch(key)) virtualExpressions[key] = expression;
                }
                var returnMissing = missingColumns.Where(column => resolution.ResolvedKeys.Contains(column, StringComparer.OrdinalIgnoreCase)).ToList();
                if (returnMissing.Count > 0)
                {
                    virtualSelect = string.Join(",", resolution.SelectFragments.Where((fragment, index) => returnMissing.Contains(resolution.ResolvedKeys[index], StringComparer.OrdinalIgnoreCase)));
                    foreach(var field in virtualFields)
                    {
                        if(!returnMissing.Contains(field.Key, StringComparer.OrdinalIgnoreCase))continue;
                        // 虚拟列仅作为返回给前端的显示列（经 virtualSelect 别名取数），
                        // 不能进入基表物理 SELECT（基表无此列，拼入会导致 Invalid column name）
                        columns.Add(new FormChooserColumn(field.Key,field.Label,field.DataType,null));
                        resolvedVirtualKeys.Add(field.Key);
                    }
                }
            }
        }
        // 过滤字段白名单校验：不在显示列/虚拟列内则忽略（回退为跨列模糊搜索）
        if(!string.IsNullOrWhiteSpace(filterField)
           && !columns.Any(column=>column.Key.Equals(filterField,StringComparison.OrdinalIgnoreCase))
           && !virtualExpressions.ContainsKey(filterField))
            filterField=null;
        var searchColumns = all
            .Where(row => IsTextLike(row.DataType))
            .Select(row => row.Key)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        // 物理 SELECT 列 = 显示列剔除虚拟列（虚拟列片段已由 virtualSelect 携带），
        // 外加只取数不展示的回填列
        var physicalColumns=columns.Where(column=>!resolvedVirtualKeys.Contains(column.Key)).ToList();
        foreach (var hidden in hiddenReturnColumns)
        {
            if (resolvedVirtualKeys.Contains(hidden.Key)) continue;
            if (!physicalColumns.Any(existing => existing.Key.Equals(hidden.Key, StringComparison.OrdinalIgnoreCase)))
                physicalColumns.Add(hidden);
        }
        var (rows,total)=await ReadChooserRowsAsync(connection,connections,table,physicalColumns,keyword,filterField,scopePredicate,scopeParameters,joins,conditions,allowedFields,sortField,sortDirection,page,pageSize,virtualSelect,virtualJoin,resolvedVirtualKeys,searchColumns,virtualExpressions,token);        return new FormChooserResult(columns,rows,total);
    }

    /// <summary>
    /// form-chooser 端点权威数据源解析：按字段 + serialNo 从 FIELD_DATASOURCE 读取
    /// FILTER_STRUCT / RETURN_ITEMS（仅服务端持有；普通用户表单定义不下发过滤条件）。
    /// serialNo 为空时取首个启用来源（向后兼容单来源调用）。
    /// </summary>
    public async Task<FieldChooserSource?> GetChooserSourceAsync(
        string masterTable,
        string? detailTable,
        string fieldKey,
        int? serialNo,
        CancellationToken token)
    {
        const string sql = """
            SELECT c.SERIAL_NO,CAST(COALESCE(c.ACTIVE_TAG,0) AS bit) AS ACTIVE_TAG,
                   LTRIM(RTRIM(ISNULL(c.SOURCE_T_ID,''))) AS SOURCE_T_ID,
                   LTRIM(RTRIM(ISNULL(c.SOURCE_DESC,''))) AS SOURCE_DESC,c.SOURCE_M_IDX,
                   c.RETURN_ITEMS,c.FILTER_STRUCT
            FROM dbo.FIELD_DATASOURCE c WITH (NOLOCK)
            WHERE LTRIM(RTRIM(c.F_ID))=@FieldKey
              AND c.T_ID IN (SELECT value FROM STRING_SPLIT(@Tables, N','))
            ORDER BY c.SERIAL_NO;
            """;
        await using var connection = connections.Create();
        await connection.OpenAsync(token);
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@FieldKey", SqlDbType.NVarChar, 100).Value = fieldKey.Trim();
        var tables = detailTable is { Length: > 0 }
            ? $"{masterTable},{detailTable}"
            : masterTable;
        command.Parameters.Add("@Tables", SqlDbType.NVarChar, 220).Value = tables;
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            var active = reader.GetBoolean(reader.GetOrdinal("ACTIVE_TAG"));
            var table = reader.GetString(reader.GetOrdinal("SOURCE_T_ID")).Trim();
            var currentSerial = reader.GetInt32(reader.GetOrdinal("SERIAL_NO"));
            if (serialNo is int requested && requested != currentSerial)
            {
                continue;
            }
            // 未启用来源一律不下发（无论是否指定 serialNo，防绕过 ACTIVE_TAG 门）
            if (table.Length == 0 || !active)
            {
                continue;
            }
            return new FieldChooserSource(
                active,
                table,
                reader.GetString(reader.GetOrdinal("SOURCE_DESC")),
                reader.IsDBNull(reader.GetOrdinal("SOURCE_M_IDX")) ? null : reader.GetInt32(reader.GetOrdinal("SOURCE_M_IDX")),
                reader.IsDBNull(reader.GetOrdinal("FILTER_STRUCT")) ? null : reader.GetString(reader.GetOrdinal("FILTER_STRUCT")),
                reader.IsDBNull(reader.GetOrdinal("RETURN_ITEMS")) ? null : reader.GetString(reader.GetOrdinal("RETURN_ITEMS")),
                currentSerial);
        }
        return null;
    }

    /// <summary>
    /// 校验选择器跨表引用列物理存在：引用别名经 catalog 映射到物理表后查 sys.columns，否则拒绝。
    /// 源表自身的裸字段由 allowedFields（FIELDS 注册集）覆盖，不在此处。
    /// </summary>
    private static async Task<bool> ValidateChooserForeignColumnsAsync(
        SqlConnection connection,
        ChooserSourceJoins catalog,
        IReadOnlyList<(string Table,string Column)> foreignColumns,
        CancellationToken token)
    {
        if (foreignColumns.Count == 0)
        {
            return true;
        }
        var aliasToTable = catalog.Joins
            .GroupBy(join => join.Alias, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(group => group.Key, group => group.First().Table, StringComparer.OrdinalIgnoreCase);
        var checks = new List<(string Table, string Column)>();
        foreach (var (alias, column) in foreignColumns)
        {
            if (alias.Equals(catalog.SourceTable, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            if (!aliasToTable.TryGetValue(alias, out var physicalTable))
            {
                return false;
            }
            checks.Add((physicalTable, column));
        }
        foreach (var group in checks.GroupBy(item => item.Table, StringComparer.OrdinalIgnoreCase))
        {
            var columns = group.Select(item => item.Column).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (!await WorkbenchSql.ColumnsExistAsync(connection, group.Key, columns, token))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>递归收集主查询裸字段（无表前缀的列引用），供源表 FIELDS 白名单校验。</summary>
    private static void CollectBareFields(ChooserFilterStruct filter, ICollection<string> fields)
    {
        foreach (var item in filter.Items)
        {
            if (item.Group is not null)
            {
                CollectBareFields(item.Group, fields);
            }
            if (item.Subquery?.Filter is { Count: > 0 })
            {
                foreach (var subItem in item.Subquery.Filter)
                {
                    CollectBareFields(new ChooserFilterStruct("AND", [subItem]), fields);
                }
            }
            if (!string.IsNullOrWhiteSpace(item.Field) && !item.Field.Contains('.', StringComparison.Ordinal))
            {
                fields.Add(item.Field.Trim());
            }
            CollectBareExpression(item.Left, fields);
            CollectBareExpression(item.Right, fields);
        }
    }

    private static void CollectBareExpression(ChooserFilterExpression? expr, ICollection<string> fields)
    {
        if (expr is null)
        {
            return;
        }
        if (expr.Kind.Equals("column", StringComparison.OrdinalIgnoreCase)
            && string.IsNullOrWhiteSpace(expr.Table)
            && !string.IsNullOrWhiteSpace(expr.Column)
            && !expr.Column.Contains('.', StringComparison.Ordinal))
        {
            fields.Add(expr.Column.Trim());
        }
        CollectBareExpression(expr.Left, fields);
        CollectBareExpression(expr.Right, fields);
    }

    /// <summary>把编译器输出参数 @cfN 重编号为 @df{offset+N}，与作用域参数（@df0..offset-1）连续绑定。</summary>
    private static string RenumberChooserParameters(string predicate, int offset)
    {
        return System.Text.RegularExpressions.Regex.Replace(
            predicate,
            "@cf(\\d+)",
            match => $"@df{offset + int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture)}");
    }

    private static async Task<IReadOnlyList<FormChooserColumnRow>> ReadChooserColumnRows(SqlConnection connection,string table,string userId,CancellationToken token)
    {
        const string sql="""
            WITH UserFields AS (
              SELECT LTRIM(RTRIM(F_ID)) AS F_ID, MIN(F_IDX) AS F_IDX, MIN(F_WIDTH) AS F_WIDTH
              FROM dbo.SYS_USER_COLUMN WITH (NOLOCK)
              WHERE USER_ID=@UserId AND T_ID=@Table AND T_ID_R=@Table
              GROUP BY LTRIM(RTRIM(F_ID))
            ), DefaultFields AS (
              SELECT LTRIM(RTRIM(F_ID)) AS F_ID, MIN(F_IDX) AS F_IDX
              FROM dbo.SYS_DEFAULT_COLUMN WITH (NOLOCK)
              WHERE T_ID=@Table AND T_ID_R=@Table
              GROUP BY LTRIM(RTRIM(F_ID))
            )
            SELECT LTRIM(RTRIM(f.F_ID)),COALESCE(NULLIF(LTRIM(RTRIM(f.F_DESC)),''),LTRIM(RTRIM(f.F_ID))),
                   COALESCE(NULLIF(LTRIM(RTRIM(f.F_TYPE)),''),'nvarchar'),CAST(COALESCE(f.IS_COST,0) AS bit),CAST(COALESCE(f.IS_SECRECY,0) AS bit),CAST(COALESCE(f.IS_VISIBLE,1) AS bit) AS IS_VISIBLE,
                   CAST(COALESCE(d.F_IDX,COALESCE(f.VERIFY_INDEX,999)) AS int) AS ORDER_IDX,
                   f.DISPLAY_FORMAT,
                   CAST(CASE WHEN u.F_ID IS NULL THEN 0 ELSE 1 END AS bit) AS SELECTED_BY_USER,
                   u.F_IDX AS USER_ORDER_IDX,
                   CAST(CASE WHEN d.F_ID IS NULL THEN 0 ELSE 1 END AS bit) AS SELECTED_BY_DEFAULT,
                   CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i2 JOIN sys.index_columns ic2 ON i2.object_id=ic2.object_id AND i2.index_id=ic2.index_id
                                         JOIN sys.columns c2 ON ic2.object_id=c2.object_id AND ic2.column_id=c2.column_id
                                         JOIN sys.tables t2 ON i2.object_id=t2.object_id JOIN sys.schemas s2 ON t2.schema_id=s2.schema_id
                                         WHERE s2.name=N'dbo' AND t2.name=@Table AND i2.is_primary_key=1 AND c2.name=f.F_ID) THEN 1 ELSE 0 END AS bit) AS IS_PK
            FROM dbo.FIELDS f WITH (NOLOCK)
            LEFT JOIN DefaultFields d ON d.F_ID=LTRIM(RTRIM(f.F_ID))
            LEFT JOIN UserFields u ON u.F_ID=LTRIM(RTRIM(f.F_ID))
            WHERE f.T_ID=@Table AND COALESCE(f.IS_VIRTUAL,0)=0
              AND EXISTS (SELECT 1 FROM sys.columns c JOIN sys.objects o ON c.object_id=o.object_id AND o.type IN ('U','V') JOIN sys.schemas s ON o.schema_id=s.schema_id WHERE s.name=N'dbo' AND o.name=@Table AND c.name=f.F_ID)
            ORDER BY CASE WHEN d.F_IDX IS NULL THEN 1 ELSE 0 END,COALESCE(d.F_IDX,COALESCE(f.VERIFY_INDEX,999)),f.F_ID;
            """;
        await using var command=new SqlCommand(sql,connection);
        command.Parameters.Add("@Table",SqlDbType.NVarChar,100).Value=table;
        command.Parameters.Add("@UserId",SqlDbType.NChar,10).Value=userId.Trim();
        await using var reader=await command.ExecuteReaderAsync(token);
        var rows=new List<FormChooserColumnRow>();
        while(await reader.ReadAsync(token))rows.Add(new(
            reader.GetString(0),reader.GetString(1),reader.GetString(2),reader.GetBoolean(3),reader.GetBoolean(4),
            reader.GetInt32(reader.GetOrdinal("ORDER_IDX")),reader.GetBoolean(reader.GetOrdinal("IS_VISIBLE")),
            reader.IsDBNull(reader.GetOrdinal("DISPLAY_FORMAT"))?null:reader.GetString(reader.GetOrdinal("DISPLAY_FORMAT")),
            reader.GetBoolean(reader.GetOrdinal("SELECTED_BY_USER")),
            reader.IsDBNull(reader.GetOrdinal("USER_ORDER_IDX"))?null:reader.GetInt32(reader.GetOrdinal("USER_ORDER_IDX")),
            reader.GetBoolean(reader.GetOrdinal("SELECTED_BY_DEFAULT")),
            reader.GetBoolean(reader.GetOrdinal("IS_PK"))));
        return rows;
    }

    /// <summary>读取回填映射引用的虚拟列定义（FIELDS.IS_VIRTUAL=1 + VIRTUAL_EXP），供 VirtualColumnResolver 解析。</summary>
    private static async Task<IReadOnlyList<WorkbenchField>> ReadChooserVirtualFieldsAsync(
        SqlConnection connection,string table,IReadOnlyList<string> columns,CancellationToken token)
    {
        if(columns.Count==0)return [];
        var placeholders=string.Join(",",columns.Select((_,i)=>$"@C{i}"));
        var sql=$"""
            SELECT LTRIM(RTRIM(f.F_ID)),COALESCE(NULLIF(LTRIM(RTRIM(f.F_DESC)),''),LTRIM(RTRIM(f.F_ID))),
                   COALESCE(NULLIF(LTRIM(RTRIM(f.F_TYPE)),''),'nvarchar'),/*EFFECTIVE_VIRTUAL_EXP*/
            FROM dbo.FIELDS f WITH (NOLOCK)
            /*DISPLAY_RELATION_APPLY*/
            WHERE f.T_ID=@Table AND COALESCE(f.IS_VIRTUAL,0)=1 AND f.F_ID IN ({placeholders});
            """.Replace("/*DISPLAY_RELATION_APPLY*/",FieldDisplayRelation.OuterApplySql)
               .Replace("/*EFFECTIVE_VIRTUAL_EXP*/",FieldDisplayRelation.EffectiveExpressionSql);
        await using var command=new SqlCommand(sql,connection);
        command.Parameters.Add("@Table",SqlDbType.NVarChar,128).Value=table;
        for(var i=0;i<columns.Count;i++)command.Parameters.Add($"@C{i}",SqlDbType.NVarChar,128).Value=columns[i];
        var result=new List<WorkbenchField>();
        await using var reader=await command.ExecuteReaderAsync(token);
        while(await reader.ReadAsync(token))
        {
            var key=reader.GetString(0).Trim();
            var label=reader.GetString(1).Trim();
            var dataType=reader.GetString(2).Trim();
            var virtualExp=reader.IsDBNull(3)?null:reader.GetString(3).Trim();
            if(string.IsNullOrWhiteSpace(virtualExp))continue;
            result.Add(new WorkbenchField(key,label,dataType,100,null,false,IsVirtual:true,VirtualExpression:virtualExp));
        }
        return result;
    }

    private static async Task<IReadOnlyList<WorkbenchField>> ReadAllTextVirtualFieldsAsync(
        SqlConnection connection,string table,CancellationToken token)
    {
        var sql="""
            SELECT LTRIM(RTRIM(f.F_ID)),COALESCE(NULLIF(LTRIM(RTRIM(f.F_DESC)),''),LTRIM(RTRIM(f.F_ID))),
                   COALESCE(NULLIF(LTRIM(RTRIM(f.F_TYPE)),''),'nvarchar'),/*EFFECTIVE_VIRTUAL_EXP*/
            FROM dbo.FIELDS f WITH (NOLOCK)
            /*DISPLAY_RELATION_APPLY*/
            WHERE f.T_ID=@Table AND COALESCE(f.IS_VIRTUAL,0)=1
              AND (LTRIM(RTRIM(ISNULL(f.VIRTUAL_EXP,'')))<>'' OR dr.TO_TABLE IS NOT NULL);
            """.Replace("/*DISPLAY_RELATION_APPLY*/",FieldDisplayRelation.OuterApplySql)
               .Replace("/*EFFECTIVE_VIRTUAL_EXP*/",FieldDisplayRelation.EffectiveExpressionSql);
        await using var command=new SqlCommand(sql,connection);
        command.Parameters.Add("@Table",SqlDbType.NVarChar,128).Value=table;
        var result=new List<WorkbenchField>();
        await using var reader=await command.ExecuteReaderAsync(token);
        while(await reader.ReadAsync(token))
        {
            var key=reader.GetString(0).Trim();
            var label=reader.GetString(1).Trim();
            var dataType=reader.GetString(2).Trim();
            var virtualExp=reader.GetString(3).Trim();
            if(!IsTextLike(dataType)||virtualExp.Length==0)continue;
            result.Add(new WorkbenchField(key,label,dataType,100,null,false,IsVirtual:true,VirtualExpression:virtualExp));
        }
        return result;
    }

    private static async Task<(IReadOnlyList<IReadOnlyDictionary<string,object?>> Rows,int Total)> ReadChooserRowsAsync(
        SqlConnection connection,DbConnectionFactory connections,string table,IReadOnlyList<FormChooserColumn> columns,string? keyword,string? filterField,string? scopePredicate,IReadOnlyList<object> scopeParameters,IReadOnlyList<string> joins,IReadOnlyList<UnifiedChooserCondition>? conditions,IReadOnlySet<string> allowedFields,string? sortField,string? sortDirection,int page,int pageSize,string? virtualSelect,string? virtualJoin,IReadOnlySet<string> virtualKeys,IReadOnlyList<string> searchColumns,IReadOnlyDictionary<string,string> virtualExpressions,CancellationToken token)
    {
        var select=string.Join(',',columns.Select(column=>$"[{table}].[{column.Key}]"));
        if(!string.IsNullOrWhiteSpace(virtualSelect))select+=","+virtualSelect;
        var predicates=new List<string>();
        // 铁律（引用数据的批核门槛）：来源表只要有 APPROVED 列，就只能引用已批核的行。
        // 判据只看列在不在——不看模块有没有启用批核/自动批核：历史数据里存在"模块没开批核、
        // 数据却带着 APPROVED=1"的形状，靠模块标志位推断会漏。
        // 放在这里而不是逐条写进 FIELD_DATASOURCE.FILTER_STRUCT：一千多条存量 + 以后新增的
        // 选择器都走这一处，加一次全覆盖。
        var approvedPredicate=await ReferenceApproval.PredicateAsync(connections,table,table,token);
        if(approvedPredicate.Length>0)predicates.Add(approvedPredicate);
        var keywordUsesVirtual = false;
        if(!string.IsNullOrWhiteSpace(keyword))
        {
            // 关键字里的 % _ [ 是 LIKE 通配符：按 ESCAPE 规则转义，否则用户搜 "50%" 会命中一切
            // 指定字段 → 单列模糊（支持虚拟列表达式）；未指定（全部）→ 全部物理文本列 + 已解析文本虚拟列 OR LIKE
            if(!string.IsNullOrWhiteSpace(filterField))
            {
                if (virtualExpressions.TryGetValue(filterField, out var virtualExpression))
                {
                    predicates.Add($"({virtualExpression}) LIKE @kw ESCAPE '\\'");
                    keywordUsesVirtual = true;
                }
                else
                {
                    predicates.Add($"[{table}].[{filterField}] LIKE @kw ESCAPE '\\'");
                }
            }
            else
            {
                var textPredicates = searchColumns
                    .Select(column=>$"[{table}].[{column}] LIKE @kw ESCAPE '\\'")
                    .Concat(virtualExpressions.Values.Select(expression => $"({expression}) LIKE @kw ESCAPE '\\'"))
                    .ToList();
                if(textPredicates.Count>0)
                    predicates.Add("("+string.Join(" OR ",textPredicates)+")");
                keywordUsesVirtual = virtualExpressions.Count > 0;
            }
        }
        if(!string.IsNullOrWhiteSpace(scopePredicate))predicates.Add($"({scopePredicate})");
        await using var command=new SqlCommand{Connection=connection};
        if(!string.IsNullOrWhiteSpace(keyword))command.Parameters.AddWithValue("@kw",$"%{EscapeLikePattern(keyword.Trim())}%");
        for(var i=0;i<scopeParameters.Count;i++)command.Parameters.AddWithValue($"@df{i}",scopeParameters[i]??DBNull.Value);
        if(conditions is { Count: > 0 })
        {
            var expressions=allowedFields.ToDictionary(field=>field,field=>$"[{table}].[{field}]",StringComparer.OrdinalIgnoreCase);
            var conditionPredicate=ChooserConditionBuilder.Build(conditions,expressions,command);
            if(conditionPredicate is not null)predicates.Add(conditionPredicate);
        }
        var where=predicates.Count>0?" WHERE "+string.Join(" AND ",predicates):"";
        var from=$"FROM dbo.[{table}] WITH (NOLOCK)";
        if(joins.Count>0)from+=" "+string.Join(" ",joins);
        if(!string.IsNullOrWhiteSpace(virtualJoin))from+=virtualJoin;
        var countFrom=$"FROM dbo.[{table}] WITH (NOLOCK)";
        if(joins.Count>0)countFrom+=" "+string.Join(" ",joins);
        if(keywordUsesVirtual && !string.IsNullOrWhiteSpace(virtualJoin))countFrom+=virtualJoin;
        // 排序字段必须在显示列白名单内（服务端校验），否则回退首列；方向仅 asc/desc。
        // 虚拟列（由 VirtualColumnResolver 解析出的显示列）不在物理列里，按 SELECT 别名排序
        // （SQL Server 允许 ORDER BY 使用选择列表别名）——否则点它的表头会静默按首列排。
        var requested = !string.IsNullOrWhiteSpace(sortField)
            ? columns.FirstOrDefault(column=>column.Key.Equals(sortField,StringComparison.OrdinalIgnoreCase))?.Key
              ?? (virtualKeys.Contains(sortField) ? sortField : null)
            : null;
        var sortColumn = requested ?? columns[0].Key;
        var sortExpression = virtualKeys.Contains(sortColumn) ? $"[{sortColumn}]" : $"[{table}].[{sortColumn}]";
        var dir = string.Equals(sortDirection,"desc",StringComparison.OrdinalIgnoreCase) ? "DESC" : "ASC";
        page=Math.Max(1,page);
        pageSize=PageWindow.NormalizePageSize(pageSize);
        var sql=$"SELECT COUNT_BIG(1) {countFrom}{where}; SELECT {select} {from}{where} ORDER BY {sortExpression} {dir} OFFSET @Offset ROWS FETCH NEXT @PageSize ROWS ONLY;";
        command.CommandText=sql;
        command.Parameters.Add("@Offset",SqlDbType.Int).Value=PageWindow.ResolveOffset(page,pageSize);
        command.Parameters.Add("@PageSize",SqlDbType.Int).Value=pageSize;
        await using var reader=await command.ExecuteReaderAsync(token);
        await reader.ReadAsync(token);
        var total=Convert.ToInt32(reader.GetInt64(0));
        await reader.NextResultAsync(token);
        var result=new List<IReadOnlyDictionary<string,object?>>();
        while(await reader.ReadAsync(token))
        {
            var row=new Dictionary<string,object?>(StringComparer.OrdinalIgnoreCase);
            for(var i=0;i<reader.FieldCount;i++)
            {
                var value=reader.IsDBNull(i)?null:reader.GetValue(i);
                row[reader.GetName(i)]=value is string text?text.Trim():value;
            }
            result.Add(row);
        }
        return (result,total);
    }




    /// <summary>选择器关键字过滤的文本类字段判定（与查询组件 IsTextLike 同口径）。</summary>
    internal static bool IsTextLike(string dataType)
    {
        var type = dataType.ToLowerInvariant();
        return type.Contains("char") || type.Contains("text") || type.Contains("date") || type.Contains("time")
            || type is "idcard" or "url" or "email" or "phoneno" or "zipcode";
    }

    /// <summary>LIKE 模式转义：把用户输入里的通配符按 ESCAPE '\' 规则转义（配合 LIKE ... ESCAPE '\'）。</summary>
    internal static string EscapeLikePattern(string value) =>
        value.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_").Replace("[", "\\[");
}

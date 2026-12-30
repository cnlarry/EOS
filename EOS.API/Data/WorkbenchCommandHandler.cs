using System.Data;
using System.Text.Json;

using EOS.API.Data.Workbench;
using EOS.API.Data.Effects;
using EOS.API.Data.Inventory;
using EOS.API.Errors;
using EOS.API.Models;
using EOS.API.Telemetry;
using Microsoft.Data.SqlClient;

namespace EOS.API.Data;

/// <summary>
/// 工作台命令处理器：
/// 记录读取/新增/修改/删除 + 主子表事务 + 服务端必填/审计列/金额复算 + 幂等键。
/// 删除路径先经 WorkbenchApprovalService.EnsureDeletionAllowedAsync 补偿守卫；
/// 审批（批核/结案/自动批核）委托 WorkbenchApprovalService；
/// 审计统一经 WorkbenchAuditWriter；数据范围统一经 WorkbenchScopeFilter（fail-closed）。
/// </summary>
public sealed class WorkbenchCommandHandler(
    DbConnectionFactory connections,
    WorkbenchAuditWriter auditWriter,
    WorkbenchApprovalService approvalService,
    WorkbenchScopeFilter scopeFilter,
    EffectEngineInvoker effectEngine,
    WorkbenchIdempotency idempotency,
    DepotStockPolicyService depotPolicies,
    WorkbenchVirtualColumnResolver virtualColumns,
    ILogger<WorkbenchCommandHandler> logger)
{
    public async Task<RecordReadResult> GetRecordAsync(
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> keyValues,
        string? dataFilter,
        CancellationToken token)
    {
        using var timing = DbTimingCollector.Instance.Measure();
        await using var connection = CreateConnection();
        await connection.OpenAsync(token);
        var pkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, null, definition.MasterTable, token);
        if (pkColumns.Count != keyValues.Count)
        {
            return new(RecordAccessStatus.KeyMismatch, null);
        }
        var masterFields = form.MasterFields.Where(field => !field.DisplayOnly && !field.IsVirtual).Select(field => field.Key).Concat(pkColumns).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        // 生命周期字段已从 MasterFields 分流（不在版式里，也不在业务字段集里），
        // 但浏览态的状态徽标/底部固定信息区要读它们的值——记录读取契约必须一并返回。
        if (form.LifecycleFields is { Count: > 0 } lifecycleFields)
        {
            foreach (var lifecycleField in lifecycleFields)
            {
                if (!masterFields.Contains(lifecycleField.Key, StringComparer.OrdinalIgnoreCase))
                {
                    masterFields.Add(lifecycleField.Key);
                }
            }
        }
        // 批核/结案状态列：表单不可编辑，但记录读取契约必须返回
        foreach (var statusColumn in WorkflowStates.RecordStatusColumns)
        {
            if (!masterFields.Contains(statusColumn, StringComparer.OrdinalIgnoreCase)
                && await WorkbenchSql.ColumnExistsAsync(connection, null, definition.MasterTable, statusColumn, token))
            {
                masterFields.Add(statusColumn);
            }
        }
        // 虚拟列（客户名称/业务员/仓库名…）本表没有物理列，靠 VIRTUAL_EXP 连表取值；
        // 表达式从定义侧取——ReadFields 已按 QUERY_RELATION 白名单筛过一遍，这里只取表单用到的那些。
        var masterVirtual = await ResolveVirtualColumnsAsync(
            connection, definition.MasterTable, VirtualFieldsFor(definition.MasterFields, form.MasterFields), token);
        var current = await WorkbenchSql.ReadRowAsync(
            connection, null, definition.MasterTable, pkColumns, keyValues,
            masterFields, masterVirtual.SelectFragments, masterVirtual.JoinFragment, token);
        if (current is null)
        {
            return new(RecordAccessStatus.NotFound, null);
        }
        if (!scopeFilter.TryBuildRecordScopePredicate(definition, dataFilter, out var scopePredicate, out var scopeParameters))
        {
            return new(RecordAccessStatus.FilterUnsupported, null);
        }
        if (!string.IsNullOrWhiteSpace(scopePredicate))
        {
            if (!await WorkbenchSql.RecordInScopeAsync(connection, null, definition.MasterTable, pkColumns, keyValues, scopePredicate, scopeParameters, token))
            {
                return new(RecordAccessStatus.OutOfScope, null);
            }
        }
        await ResolveChooserDisplaysAsync(connection, null, definition.ModuleId, definition.MasterTable, form.MasterFields, current, keyValues, token);
        var detailBundles = new List<RecordDetailTableBundle>();
        foreach (var detailTable in EffectiveDetailTables(definition))
        {
            var tableFields = DetailFormFields(form, detailTable.TableId);
            if (tableFields.Count == 0)
            {
                detailBundles.Add(new RecordDetailTableBundle(detailTable.TableId, []));
                continue;
            }
            var fkColumns = DetailForeignKeyColumns(detailTable, pkColumns);
            var detailFields = tableFields.Where(field => !field.DisplayOnly && !field.IsVirtual).Select(field => field.Key).Concat(fkColumns).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var detailVirtual = await ResolveVirtualColumnsAsync(
                connection, detailTable.TableId, VirtualFieldsFor(detailTable.Fields ?? definition.DetailFields, tableFields), token);
            var rows = await WorkbenchSql.ReadRowsAsync(
                connection, null, detailTable.TableId, fkColumns, keyValues,
                detailFields, detailVirtual.SelectFragments, detailVirtual.JoinFragment, token);
            await ResolveDetailChooserDisplaysAsync(connection, null, definition.ModuleId, detailTable.TableId, tableFields, rows, keyValues, token);
            detailBundles.Add(new RecordDetailTableBundle(detailTable.TableId, rows));
        }
        var flowState = await ReadFlowStateAsync(connection, definition.ModuleId, WorkbenchKeyCondition.Build(pkColumns, keyValues), token);
        return new(RecordAccessStatus.Ok, new RecordBundle(current, detailBundles), flowState);
    }

    /// <summary>
    /// 模块生效的明细表清单：优先按定义里的 DetailTables（按 SORT_NO 排序）；
    /// 旧快照只带单明细投影时按主表主键同名列合成一张，保证读取/保存路径仍按统一模型循环。
    /// </summary>
    internal static IReadOnlyList<WorkbenchDetailTableDefinition> EffectiveDetailTables(WorkbenchDefinition definition)
    {
        if (definition.DetailTables is { Count: > 0 } tables)
        {
            return tables;
        }
        if (string.IsNullOrWhiteSpace(definition.DetailTable))
        {
            return [];
        }
        return
        [
            new WorkbenchDetailTableDefinition(
                definition.ModuleId,
                definition.DetailTable,
                10,
                null,
                string.Join(';', definition.MasterPkOrder),
                definition.MasterPkOrder,
                definition.DetailNoFields,
                definition.DetailNoSave,
                null,
                false,
                definition.DetailTable,
                definition.DetailFields)
        ];
    }

    /// <summary>明细表承载主表主键的列清单：声明列数与主表主键列数一致时按声明，否则回落同名主键列。</summary>
    internal static IReadOnlyList<string> DetailForeignKeyColumns(
        WorkbenchDetailTableDefinition table, IReadOnlyList<string> masterPkColumns) =>
        table.ForeignKeyColumns.Count == masterPkColumns.Count ? table.ForeignKeyColumns : masterPkColumns;

    /// <summary>取某张明细表在表单定义里按权限/模式过滤后的字段集。</summary>
    internal static IReadOnlyList<FormFieldDefinition> DetailFormFields(FormDefinition form, string tableId)
    {
        if (form.DetailTables is { Count: > 0 } tables)
        {
            var match = tables.FirstOrDefault(table => table.TableId.Equals(tableId, StringComparison.OrdinalIgnoreCase));
            if (match is not null)
            {
                return match.Fields;
            }
        }
        return form.DetailTable is not null && form.DetailTable.Equals(tableId, StringComparison.OrdinalIgnoreCase)
            ? form.DetailFields
            : [];
    }

    /// <summary>
    /// 表单里出现、且定义侧带表达式的虚拟列。
    /// 取定义侧（而非直接查 FIELDS）是因为它已经在 ReadFields 里按 QUERY_RELATION 白名单解析过一遍，
    /// 解析不了的虚拟列压根不在定义里——这里再筛一次，避免把不可能取到值的字段带上。
    /// </summary>
    internal static List<WorkbenchField> VirtualFieldsFor(
        IReadOnlyList<WorkbenchField> definitionFields, IReadOnlyList<FormFieldDefinition> formFields)
    {
        var wanted = formFields
            .Where(field => field.IsVirtual)
            .Select(field => field.Key)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        return wanted.Count == 0
            ? []
            : definitionFields.Where(field => field.IsVirtual && wanted.Contains(field.Key)).ToList();
    }

    /// <summary>
    /// 虚拟列受控解析：返回的 <c>SelectFragments</c> 直接拼进 SELECT、<c>JoinFragment</c> 直接拼进 FROM。
    /// 表名/列名只来自 QUERY_RELATION 白名单与物理存在性校验；解析不了的字段进 UnresolvedKeys
    /// （读取时该字段值为空），不影响同一次读取里的其它字段。
    /// </summary>
    private async Task<VirtualColumnResolution> ResolveVirtualColumnsAsync(
        SqlConnection connection, string table, IReadOnlyList<WorkbenchField> virtualFields, CancellationToken token)
        => virtualFields.Count == 0
            ? new VirtualColumnResolution([], string.Empty, [], [], [])
            : await virtualColumns.ResolveDefinitionAsync(connection, table, virtualFields, token, baseAlias: "__base");

    /// <summary>读取单据在途流程状态（WF_MONITOR.WF_STATE → FlowState 投影；无实例=None）。</summary>
    private static async Task<FlowState> ReadFlowStateAsync(
        SqlConnection connection, int moduleId, string keyCondition, CancellationToken token)
    {
        const string sql = """
            SELECT TOP 1 LTRIM(RTRIM(ISNULL(WF_STATE,''))) FROM dbo.WF_MONITOR WITH (NOLOCK)
            WHERE WF_M_IDX=@ModuleId AND KEY_VALUE=@KeyValue;
            """;
        await using var command = new SqlCommand(sql, connection);
        command.Parameters.Add("@ModuleId", SqlDbType.Int).Value = moduleId;
        command.Parameters.Add("@KeyValue", SqlDbType.VarChar, 200).Value = keyCondition;
        var state = await command.ExecuteScalarAsync(token) as string;
        return state switch
        {
            "0" => FlowState.InProgress,
            "1" => FlowState.Completed,
            "2" => FlowState.Withdrawn,
            _ => FlowState.None,
        };
    }

    /// <summary>
    /// 新增记录。
    /// <paramref name="dryRun"/> 为真时跑完整条路径（校验、单号、效果链、状态翻转）后**无条件回滚**，
    /// 用于"预演与执行天然一致"的预演：同一段代码、同一个事务，只把提交换成回滚
    /// （并跳过提交之后才发生的自动批核）。
    /// </summary>
    public async Task<RecordSaveResult> CreateRecordAsync(
        WorkbenchDefinition definition,
        FormDefinition form,
        SaveRecordRequest request,
        string employeeName,
        string userId,
        string? dataFilter,
        CancellationToken token,
        bool dryRun = false)
    {
        var idempotencyKey = NormalizeIdempotencyKey(request.IdempotencyKey);
        await using var connection = CreateConnection();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(token);
        if (idempotencyKey is not null && !dryRun)
        {
            var existing = await idempotency.TryClaimAsync(connection, transaction, idempotencyKey, definition.ModuleId, "INSERT", token);
            if (existing is { ResultKey: not null })
            {
                await transaction.CommitAsync(token);
                return RecordSaveResult.Success(ParseResultKey(existing.ResultKey));
            }
        }

        var pkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, definition.MasterTable, token);
        if (pkColumns.Count == 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "NO_PRIMARY_KEY", "模块主表缺少主键定义。");
        }
        var masterIdentity = await WorkbenchSql.GetIdentityColumnsAsync(connection, transaction, definition.MasterTable, token);

        // 主表金额校验按单据币别精度（ADR-037）：日元单据不接受 2 位小数
        var (masterAmountDecimals, _) = await CurrencyPrecision.ReadAsync(
            connection,
            transaction,
            request.Values.TryGetValue("CURR_ID", out var newDocCurr) ? newDocCurr : null,
            token);
        var validation = RecordPayloadValidator.ValidateSubmitted(form.MasterFields, request.Values, masterAmountDecimals);
        if (validation.Errors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", validation.Errors);
        }
        var values = new Dictionary<string, object?>(validation.Converted, StringComparer.OrdinalIgnoreCase);
        RecordPayloadValidator.ApplyDefaults(form.MasterFields, values);
        FormDefaultRules.Apply(definition.ModuleId, form.MasterFields, values);

        // 领域规则：自动单号 + 默认单别
        var businessRule = definition.BusinessRule;
        var numberWarnings = new List<SaveWarning>();
        if (businessRule is { AutoBillNo: true, BillNoField: not null, BillTypeField: not null })
        {
            var existingNo = values.GetValueOrDefault(businessRule.BillNoField);
            if (existingNo is null || string.IsNullOrWhiteSpace(ValueToString(existingNo)))
            {
                var newNo = await BillNoGenerator.GenerateAsync(connection, transaction, definition.ModuleId, token);
                if (newNo is not null)
                {
                    values[businessRule.BillNoField] = newNo;
                }
            }
            else
            {
                var consume = await DocumentNumberReservationService.ConsumeForCreateAsync(
                    connection, transaction, definition, values, userId, token);
                if (consume.ErrorCode is not null)
                {
                    var fieldKey = consume.FieldKey ?? businessRule.BillNoField;
                    return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, consume.ErrorCode,
                        consume.ErrorMessage ?? "单号预占无效。",
                        [new FieldError(fieldKey, consume.ErrorMessage ?? "单号预占无效。", consume.ErrorCode)]);
                }
                if (consume.Warning is not null) numberWarnings.Add(consume.Warning);
            }
            var existingType = values.GetValueOrDefault(businessRule.BillTypeField);
            if (existingType is null || string.IsNullOrWhiteSpace(ValueToString(existingType)))
            {
                var billCode = await BillNoGenerator.GetDefaultBillCodeAsync(connection, transaction, definition.ModuleId, token);
                if (billCode is not null)
                {
                    values[businessRule.BillTypeField] = billCode;
                }
            }
        }

        var finalErrors = RecordPayloadValidator.CheckRequiredAndRegex(form.MasterFields, values);
        if (finalErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", finalErrors);
        }
        var areaResult = await AreaCascadeService.ApplyAsync(connection, transaction, form.MasterFields, values, token);
        if (areaResult.Errors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", areaResult.Errors);
        }
        var referenceErrors = await ReferenceGuardService.ValidateAsync(connection, transaction, form.MasterFields, values, token);
        if (referenceErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", referenceErrors);
        }
        var fillErrors = await FillServerColumnsAsync(connection, transaction, definition.MasterTable, form.MasterFields, values, employeeName, true, token);
        if (fillErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "SERVER_FILL_MISSING", "存在服务端必填字段未登记填充规则。", fillErrors);
        }
        // 只读联动列（汇率/税率等）前端不会提交：在落库前补齐，INSERT 与明细判据读的是同一份值
        var derived = await MasterDerivedColumnFiller.FillAsync(
            connection, transaction, definition, form.MasterFields, values, CarryRowsFor(definition, request), token,
            validation.Converted.Keys);
        if (derived.Error is { } derivedError)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, derivedError.Code, derivedError.Message, [derivedError]);
        }

        foreach (var pk in pkColumns)
        {
            if (masterIdentity.Contains(pk))
            {
                continue;
            }
            if (!values.ContainsKey(pk) || values[pk] is null)
            {
                return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "REQUIRED_FIELD_MISSING", $"主键字段 {pk} 不能为空。", [new FieldError(pk, "主键字段不能为空。", "REQUIRED_FIELD_MISSING")]);
            }
        }

        var keyValues = pkColumns.Select(column => ValueToString(values.GetValueOrDefault(column))).ToList();

        var formKeys = form.MasterFields.Where(field => !field.IsVirtual && values.ContainsKey(field.Key) && !masterIdentity.Contains(field.Key)).Select(field => field.Key).ToList();
        // 服务端持有值（审计/归属回填）可能不在表单定义内（表单隐藏），按物理存在补回；
        // 非物理键一律排除，阻断幽灵列进入 INSERT。
        var masterPhysical = await WorkbenchSql.GetPhysicalColumnsAsync(connection, transaction, definition.MasterTable, token);
        var insertColumns = BuildInsertColumns(formKeys, values, masterPhysical, masterIdentity);
        if (insertColumns.Count == 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "NO_WRITABLE_FIELDS", "没有可写入的字段。");
        }
        decimal? identityValue;
        try
        {
            identityValue = await InsertRowAsync(connection, transaction, definition.MasterTable, insertColumns, values, masterIdentity, token);
        }
        // 唯一键冲突（2601 唯一索引 / 2627 主键）不是异常状态，而是用户可预期的输入——编号撞车。
        // 一律转成可读的 400，原始 SqlException 进日志，不再让它穿透成 500 并把库错误原文透出。
        // 自动单号模块的单号冲突语义不同：单号是服务端预生成的预览值，重新保存即可拿到新号，
        // 因此保留 BILL_NO_CONFLICT 的专门文案。
        catch (SqlException ex) when (ex.Number is 2601 or 2627)
        {
            var parsed = TryParseDuplicateIndexName(ex.Message, out var duplicateIndexName);
            var conflict = parsed
                ? await ReadConflictIndexColumnsAsync(connection, transaction, definition.MasterTable, duplicateIndexName, token)
                : new ConflictIndex(Array.Empty<string>(), false);

            if (businessRule is { AutoBillNo: true, BillNoField: not null }
                && IndexCoversBillNo(conflict, pkColumns, businessRule.BillNoField))
            {
                return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BILL_NO_CONFLICT",
                    "单号已被占用，请重新保存以获取新单号。");
            }

            var duplicatedKeys = pkColumns
                .Where(pk => conflict.Columns.Contains(pk, StringComparer.OrdinalIgnoreCase))
                .ToArray();
            logger.LogWarning(ex, "统一表单新增唯一键冲突 module={ModuleId} table={Table} index={Index} key={Key}",
                definition.ModuleId, definition.MasterTable, duplicateIndexName, string.Join(',', keyValues));
            return duplicatedKeys.Length > 0
                ? RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "DUPLICATE_RECORD_KEY",
                    $"该编号已存在：{string.Join('、', keyValues)}。请更换后重试。",
                    duplicatedKeys.Select(pk => new FieldError(pk, "该值已存在，请更换后重试。", "DUPLICATE_RECORD_KEY")).ToArray())
                : RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "DUPLICATE_RECORD_KEY",
                    "该记录已存在（唯一键冲突），请检查编号等唯一字段后重试。");
        }
        // 必填列为空、内容超长、外键不存在：同属用户可预期的输入问题，一律转成带字段的 400。
        catch (SqlException ex) when (WriteFailureTranslator.IsExpectedWriteFailure(ex))
        {
            var masterFailure = WriteFailureTranslator.Translate(ex, definition.MasterTable);
            logger.LogWarning(ex, "统一表单新增写入被拒 module={ModuleId} table={Table} code={Code}",
                definition.ModuleId, definition.MasterTable, masterFailure.Code);
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, masterFailure.Code, masterFailure.Message, [masterFailure]);
        }
        if (identityValue is not null && masterIdentity.Count > 0)
        {
            values[masterIdentity[0]] = identityValue;
            keyValues = pkColumns.Select(column => ValueToString(values.GetValueOrDefault(column))).ToList();
        }

        // After insert, the record must stay within the module contract (module FILTER + DATA_FILTER + EXEC_TAG).
        // 谓词在这里先构建（配置不支持即早失败、与记录内容无关），但**判定后移到 SAVE 效果链之后**：
        // 有些模块的过滤条件依赖"判别字段"（如托外/补料标志、模具性质、报关方式），而这些字段是
        // 模块身份、由服务端在保存期写入（既有实现亦然）。早期判定会把这类新建一律拒掉——效果再写也来不及。
        // 修改路径本来就是"改完 + 跑完效果再判"，这里与它对齐。
        if (!scopeFilter.TryBuildRecordScopePredicate(definition, dataFilter, out var scopePredicate, out var scopeParameters))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.FilterUnsupported, ApiErrorCodes.DataFilterUnsupported, "当前数据过滤条件尚不支持，已拒绝执行。");
        }

        //  D1-d（WS-16）：档 2「建议」在**保存期**就给出并写入建议位置——草稿上看得见、改得动；
        // 档 3「强制」不在这里处理（保存期拒绝会让草稿存不下来，刻意不做），档 0/1 位置由人定。
        var (detailRequests, suggestionWarnings) = await ApplyDepotLocationSuggestionsAsync(
            connection, transaction, definition, request.DetailTables, depotPolicies, token);
        var detailSave = await SaveDetailsAsync(connection, transaction, definition, form, pkColumns, keyValues, values, detailRequests, employeeName, true, token);
        if (detailSave.Errors is not null)
        {
            return DetailFailure(detailSave.Errors);
        }
        await WriteChooserSourceMemoAsync(connection, transaction, definition, form, keyValues, detailSave.Tables, request, employeeName, token);
        // 必须在 SAVE 效果链**之前**补主表价税合计：收款/付款单的冲抵效果按
        // "实收/实付 = 价税合计 − 折扣 − 冲抵合计"重算结算列，而 AMOUNT_TAX 只有在这里补上，
        // 否则效果里 NULL 参与算术、结算列被覆盖成 NULL（用户填的实收金额凭空消失）。
        await FillMasterAmountTaxFromDetailAsync(connection, transaction, definition, token);
        await SavePrepayOffsetsAsync(connection, transaction, businessRule, pkColumns, keyValues, request.PrepayOffsets, token);
        // 目录校验（SAVE 阶段）是模块的声明式校验目录，独立于"谁负责保存后行为"：
        // 无论该模块走效果动作还是遗留钩子，都必须先过这道闸。
        if (await effectEngine.ValidateStageAsync(connection, transaction, definition, EffectEvent.Save, keyValues, token) is { } saveValidation)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BUSINESS_VALIDATION_FAILED", saveValidation);
        }
        // 保存后行为来自效果目录（SAVE 阶段动作链）。遗留保存后过程钩子（MODULES.AFTERSAVE_SP）
        // 已从库内物理删除，故没有"未配动作就回落调过程"这一分支了。
        var effectRun = await effectEngine.TryRunAsync(
            connection, transaction, definition, EffectEvent.Save, keyValues, userId, token);
        if (effectRun.Ran && effectRun.Error is not null)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BUSINESS_VALIDATION_FAILED", effectRun.Error);
        }
        if (await DetailRequirementAsync(connection, transaction, definition, pkColumns, keyValues, detailRequests, token) is { } detailRequirement)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "明细数据校验未通过。", detailRequirement);
        }
        await RecalculateMasterAmountsAsync(connection, transaction, definition, token);
        // 与修改路径同一落点：跑完 SAVE 效果链之后再判"记录是否仍在模块范围内"。
        if (!string.IsNullOrWhiteSpace(scopePredicate)
            && !await WorkbenchSql.RecordInScopeAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, scopePredicate, scopeParameters, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "RECORD_OUT_OF_MODULE_FILTER", "新建记录不满足模块过滤条件，无法保存。");
        }
        await auditWriter.WriteEventAsync(connection, transaction, definition.ModuleId, string.Join(',', keyValues),
            "INSERT", "新增记录", userId, "WORKBENCH_RECORD", result: 1, fieldChanges: null, token);
        if (idempotencyKey is not null)
        {
            await idempotency.CompleteAsync(connection, transaction, idempotencyKey, SerializeResultKey(keyValues), false, token);
        }
        await FinishAsync(transaction, dryRun, token);
        logger.LogInformation("统一表单新增 module={ModuleId} master={Master} key={Key} dryRun={DryRun}",
            definition.ModuleId, definition.MasterTable, string.Join(',', keyValues), dryRun);
        // 建议位置是"已保存但有说明"的一类结果：写在告警里回传前端，别让它悄悄发生
        IReadOnlyList<SaveWarning>? warnings = numberWarnings.Count > 0 || suggestionWarnings.Count > 0
            ? [.. numberWarnings, .. suggestionWarnings] : null;
        // 预演到此为止：自动批核发生在提交之后（自带事务），回滚后执行它就会真的生效。
        if (dryRun)
        {
            return RecordSaveResult.Success(keyValues, warnings);
        }
        if (definition.AutoApprove)
        {
            // 自动批核模块：保存成功后立即进入批核生效（保存事务提交后执行，生效链自带事务）；
            // 经办人取当前保存人——谁保存的这条记录，就是谁让它生效的；
            // 失败不回滚保存：以 warnings 回传前端提示「已保存，但自动批核失败」，单据停在未批核态可重试。
            var autoResult = await approvalService.AutoApproveAsync(definition, keyValues, employeeName, userId, token);
            if (autoResult.Status != RecordAccessStatus.Ok)
            {
                logger.LogWarning("自动批核失败 module={ModuleId} key={Key} code={Code} message={Message}",
                    definition.ModuleId, string.Join(',', keyValues), autoResult.ErrorCode, autoResult.ErrorMessage);
                warnings = [.. warnings ?? [], new SaveWarning("AUTO_APPROVE_FAILED",
                    $"已保存，但自动批核失败：{autoResult.ErrorMessage ?? autoResult.ErrorCode ?? "未知原因"}")];
            }
        }
        return RecordSaveResult.Success(keyValues, warnings);
    }

    /// <summary>修改记录；<paramref name="dryRun"/> 语义与 <see cref="CreateRecordAsync"/> 一致（跑完即回滚）。</summary>
    public async Task<RecordSaveResult> UpdateRecordAsync(
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> keyValues,
        SaveRecordRequest request,
        string employeeName,
        string userId,
        string? dataFilter,
        CancellationToken token,
        bool dryRun = false)
    {
        var idempotencyKey = NormalizeIdempotencyKey(request.IdempotencyKey);
        await using var connection = CreateConnection();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(token);
        if (idempotencyKey is not null && !dryRun)
        {
            var existing = await idempotency.TryClaimAsync(connection, transaction, idempotencyKey, definition.ModuleId, "UPDATE", token);
            if (existing is { ResultKey: not null })
            {
                await transaction.CommitAsync(token);
                return RecordSaveResult.Success(ParseResultKey(existing.ResultKey));
            }
        }

        var pkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, definition.MasterTable, token);
        if (pkColumns.Count != keyValues.Count)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.KeyMismatch, "RECORD_KEY_MISMATCH", "主键数量与模块主键不匹配。");
        }
        var masterFields = form.MasterFields.Where(field => !field.DisplayOnly && !field.IsVirtual).Select(field => field.Key).Concat(pkColumns).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        // 批核/结案状态列：表单不可编辑，但记录读取契约必须返回（用于编辑前状态校验）
        foreach (var statusColumn in new[] { "APPROVED", "FINISHED" })
        {
            if (!masterFields.Contains(statusColumn, StringComparer.OrdinalIgnoreCase)
                && await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, statusColumn, token))
            {
                masterFields.Add(statusColumn);
            }
        }
        var current = await WorkbenchSql.ReadRowAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, masterFields, token);
        if (current is null)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.NotFound, "RECORD_NOT_FOUND", "记录不存在。");
        }
        // 状态校验：已结案 / 已批核的单据禁止编辑
        if (IsStatusTrue(current, "FINISHED"))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed,
                Workbench.LifecycleEditGuards.FinishedCode, Workbench.LifecycleEditGuards.FinishedMessage);
        }
        if (IsStatusTrue(current, "APPROVED"))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed,
                Workbench.LifecycleEditGuards.ConfirmedCode, Workbench.LifecycleEditGuards.ConfirmedMessage);
        }
        // 在途流程守卫：流程审批中的单据禁止编辑（审批人批的是送审时快照，改后需先撤回再重提）
        var editKeyCondition = WorkbenchKeyCondition.Build(pkColumns, keyValues);
        if (await WorkflowEngine.HasActiveFlowAsync(connection, transaction, definition.ModuleId, editKeyCondition, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed,
                Workbench.LifecycleEditGuards.FlowInProgressCode, Workbench.LifecycleEditGuards.FlowInProgressMessage);
        }
        // Target record must be within the module contract before editing
        if (!scopeFilter.TryBuildRecordScopePredicate(definition, dataFilter, out var scopePredicate, out var scopeParameters))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.FilterUnsupported, ApiErrorCodes.DataFilterUnsupported, "当前数据过滤条件尚不支持，已拒绝执行。");
        }
        if (!string.IsNullOrWhiteSpace(scopePredicate)
            && !await WorkbenchSql.RecordInScopeAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, scopePredicate, scopeParameters, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.OutOfScope, "RECORD_OUT_OF_SCOPE", "目标记录不在当前用户数据范围内。");
        }

        // 并发校验：快路径先给出**字段级**错误（用户知道是哪一格过期了），
        // 真正的原子性由下面 UPDATE 的 CAS 谓词兜底（见 L104）。
        var comparableOriginals = request.Original is null || request.Original.Count == 0
            ? []
            : await ReadComparableOriginalsAsync(connection, transaction, definition, form, request.Original, current, keyValues, token);
        foreach (var (key, expected, _, display) in comparableOriginals)
        {
            // 预检比的是"客户端看到的那个视图"（Display，可能经过展示解析），否则 1418 那类单据永远存不了
            if (ValuesEqual(expected, display))
            {
                continue;
            }
            logger.LogDebug("并发冲突诊断 field={Field} expected=[{Expected}] current=[{Current}]",
                key, expected, display);
            return RecordSaveResult.Failed(RecordAccessStatus.ConcurrentModified, "CONCURRENT_MODIFIED", "字段内容已被他人修改，请刷新后重试！", [new FieldError(key, "字段内容已被他人修改，请刷新后重试！", "CONCURRENT_MODIFIED")]);
        }

        var (updateAmountDecimals, _) = await CurrencyPrecision.ReadAsync(
            connection,
            transaction,
            request.Values.TryGetValue("CURR_ID", out var updatedDocCurr) ? updatedDocCurr : null,
            token);
        var validation = RecordPayloadValidator.ValidateSubmitted(form.MasterFields, request.Values, updateAmountDecimals);
        if (validation.Errors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", validation.Errors);
        }
        // 主档编号（主键）不可改：编辑态的表单定义已把它标成只读，这里是绕过定义的第二道闸——
        // 提交值与记录键同值算"原样回传"，不同值直接拒（写入侧跳过主键列，静默丢弃会让人以为改成功了）。
        var immutableKeyErrors = RecordPayloadValidator.CheckImmutableKeys(pkColumns, keyValues, validation.Converted);
        if (immutableKeyErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed,
                RecordPayloadValidator.ImmutableKeyCode, RecordPayloadValidator.ImmutableKeyMessage, immutableKeyErrors);
        }
        var merged = new Dictionary<string, object?>(current, StringComparer.OrdinalIgnoreCase);
        foreach (var (key, value) in validation.Converted)
        {
            merged[key] = value;
        }
        // 与新增路径同一落点、同一口径：只读联动列在写主表前补齐；来源列本次被改（换币别/税别）
        // 时按新来源重取，否则记录里既有的联动值会留在改过来源的单据上。
        var derivedUpdate = await MasterDerivedColumnFiller.FillAsync(
            connection, transaction, definition, form.MasterFields, merged, CarryRowsFor(definition, request), token,
            validation.Converted.Keys);
        if (derivedUpdate.Error is { } derivedUpdateError)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, derivedUpdateError.Code, derivedUpdateError.Message, [derivedUpdateError]);
        }
        var finalErrors = RecordPayloadValidator.CheckRequiredAndRegex(form.MasterFields, merged);
        if (finalErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", finalErrors);
        }
        var areaResult = await AreaCascadeService.ApplyAsync(connection, transaction, form.MasterFields, merged, token);
        if (areaResult.Errors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", areaResult.Errors);
        }
        var referenceErrors = await ReferenceGuardService.ValidateAsync(connection, transaction, form.MasterFields, merged, token);
        if (referenceErrors.Count > 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "数据校验未通过。", referenceErrors);
        }

        var sets = new List<(string Column, object? Value)>();
        foreach (var (key, value) in validation.Converted)
        {
            // 主键列不进 SET：走到这里的主键值已由 CheckImmutableKeys 校过与记录键同值，等于没改
            // （键是记录的定位条件，改键不是"改字段"而是"换一条记录"）。
            if (pkColumns.Contains(key, StringComparer.OrdinalIgnoreCase))
            {
                continue;
            }
            sets.Add((key, value));
        }
        // 补齐出来的派生列（原值为空）随本次提交一并落库
        foreach (var (column, value) in derivedUpdate.Filled)
        {
            if (pkColumns.Contains(column, StringComparer.OrdinalIgnoreCase)) continue;
            if (sets.Any(item => item.Column.Equals(column, StringComparison.OrdinalIgnoreCase))) continue;
            sets.Add((column, value));
        }
        // 区划控件回填的路径快照（nameField）：覆盖/补齐到 SET
        foreach (var (column, value) in areaResult.Filled)
        {
            if (pkColumns.Contains(column, StringComparer.OrdinalIgnoreCase)) continue;
            var existingIndex = sets.FindIndex(item => item.Column.Equals(column, StringComparison.OrdinalIgnoreCase));
            if (existingIndex >= 0) sets[existingIndex] = (column, value);
            else sets.Add((column, value));
        }
        if (await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "MODIFIED_BY", token))
        {
            sets.Add(("MODIFIED_BY", employeeName));
        }
        if (await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "MODIFIED_TIME", token))
        {
            sets.Add(("MODIFIED_TIME", DateTime.Now));
        }
        if (sets.Count > 0)
        {
            var setSql = string.Join(',', sets.Select((item, index) => $"[{item.Column}]=@s{index}"));
            var where = string.Join(" AND ", pkColumns.Select((column, index) => $"[{column}]=@k{index}"));
            // CAS：把 original 的期望值下推成 WHERE 谓词，消除「检查 → 写入」之间的窗口（L104）。
            // 语义：这一行**仍是客户端看到的那一版**才允许写；否则 0 行受影响，回 CONCURRENT_MODIFIED。
            // 只下推"展示解析没有改写"的列（Expected 与物理值一致）——被改写的列拿物理值比展示值会假冲突。
            // 只保护**本次真正要写的列**：`original` 里其它列这次没动，写不写它们与本次并发无关，
            // 无谓地下推会把"别人改了别的字段"也判成本次冲突。
            var writtenColumns = sets.Select(item => item.Column).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var cas = BuildCasPredicate(
                comparableOriginals
                    .Where(item => writtenColumns.Contains(item.Key))
                    .Select(item => (item.Key, item.Expected, item.Physical))
                    .ToList(),
                pkColumns);
            await using var command = new SqlCommand($"UPDATE dbo.[{definition.MasterTable}] SET {setSql} WHERE {where}{cas.Sql};", connection, transaction);
            for (var i = 0; i < sets.Count; i++)
            {
                command.Parameters.AddWithValue($"@s{i}", WorkbenchSql.NormalizeDbValue(sets[i].Value));
            }
            foreach (var (name, value) in cas.Parameters)
            {
                command.Parameters.AddWithValue(name, value);
            }
            WorkbenchSql.AddKeyParameters(command, pkColumns, keyValues);
            int affected;
            try
            {
                affected = await command.ExecuteNonQueryAsync(token);
            }
            // 修改把必填列改空、或把值改超长：同属输入问题，转成字段级 400（与新增同口径）。
            catch (SqlException ex) when (WriteFailureTranslator.IsExpectedWriteFailure(ex))
            {
                var updateFailure = WriteFailureTranslator.Translate(ex, definition.MasterTable);
                logger.LogWarning(ex, "统一表单修改写入被拒 module={ModuleId} table={Table} code={Code}",
                    definition.ModuleId, definition.MasterTable, updateFailure.Code);
                return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, updateFailure.Code, updateFailure.Message, [updateFailure]);
            }
            if (affected == 0)
            {
                // 0 行有两种可能：记录被删了，或这期间有人改了 CAS 谓词里的某一列。
                // 不区分的话，"别人先保存了"会被报成"记录不存在"——用户按提示去刷新，越刷越糊涂。
                var stillThere = await WorkbenchSql.ReadRowAsync(
                    connection, transaction, definition.MasterTable, pkColumns, keyValues, pkColumns, token);
                if (stillThere is null)
                {
                    return RecordSaveResult.Failed(RecordAccessStatus.NotFound, "RECORD_NOT_FOUND", "记录不存在。");
                }
                var conflicted = string.Empty;
                if (cas.Keys.Count > 0)
                {
                    var fresh = await WorkbenchSql.ReadRowAsync(
                        connection, transaction, definition.MasterTable, pkColumns, keyValues, cas.Keys, token);
                    conflicted = (fresh is null
                        ? null
                        : comparableOriginals.FirstOrDefault(item =>
                            cas.Keys.Contains(item.Key, StringComparer.OrdinalIgnoreCase)
                            && !ValuesEqual(item.Expected, fresh.GetValueOrDefault(item.Key))).Key)
                        ?? cas.Keys[0];
                }
                logger.LogDebug("并发冲突（CAS 未命中） module={ModuleId} field={Field}",
                    definition.ModuleId, conflicted);
                return RecordSaveResult.Failed(RecordAccessStatus.ConcurrentModified, "CONCURRENT_MODIFIED",
                    "字段内容已被他人修改，请刷新后重试！",
                    [new FieldError(conflicted, "字段内容已被他人修改，请刷新后重试！", "CONCURRENT_MODIFIED")]);
            }
        }

        // 与新增路径同一落点、同一口径：档 2 的建议位置在保存期写入（见 DepotLocationSuggestionService）
        var (detailRequests, updateSuggestionWarnings) = await ApplyDepotLocationSuggestionsAsync(
            connection, transaction, definition, request.DetailTables, depotPolicies, token);
        var detailSave = await SaveDetailsAsync(connection, transaction, definition, form, pkColumns, keyValues, merged, detailRequests, employeeName, false, token);
        if (detailSave.Errors is not null)
        {
            return DetailFailure(detailSave.Errors);
        }
        await WriteChooserSourceMemoAsync(connection, transaction, definition, form, keyValues, detailSave.Tables, request, employeeName, token);
        var businessRule = definition.BusinessRule;
        // 与新增路径同一落点与同一理由：价税合计必须在 SAVE 效果链之前补齐。
        await FillMasterAmountTaxFromDetailAsync(connection, transaction, definition, token);
        await SavePrepayOffsetsAsync(connection, transaction, businessRule, pkColumns, keyValues, request.PrepayOffsets, token);
        // 目录校验（SAVE 阶段）是模块的声明式校验目录，独立于"谁负责保存后行为"：
        // 无论该模块走效果动作还是遗留钩子，都必须先过这道闸。
        if (await effectEngine.ValidateStageAsync(connection, transaction, definition, EffectEvent.Save, keyValues, token) is { } saveValidation)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BUSINESS_VALIDATION_FAILED", saveValidation);
        }
        // 同新增路径：执行 SAVE 阶段动作链（遗留保存后过程钩子已物理删除，无回落分支）。
        var effectRun = await effectEngine.TryRunAsync(
            connection, transaction, definition, EffectEvent.Save, keyValues, userId, token);
        if (effectRun.Ran && effectRun.Error is not null)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BUSINESS_VALIDATION_FAILED", effectRun.Error);
        }
        if (await DetailRequirementAsync(connection, transaction, definition, pkColumns, keyValues, detailRequests, token) is { } detailRequirement)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED", "明细数据校验未通过。", detailRequirement);
        }
        await RecalculateMasterAmountsAsync(connection, transaction, definition, token);
        // 收紧：修改后记录仍须满足模块契约（防止把记录改出过滤范围）
        if (!string.IsNullOrWhiteSpace(scopePredicate)
            && !await WorkbenchSql.RecordInScopeAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, scopePredicate, scopeParameters, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "RECORD_OUT_OF_MODULE_FILTER", "修改后记录不满足模块过滤条件，无法保存。");
        }
        var changes = new List<string>();
        var fieldChanges = new List<AuditFieldChange>();
        foreach (var (key, value) in validation.Converted)
        {
            var field = form.MasterFields.FirstOrDefault(item => item.Key.Equals(key, StringComparison.OrdinalIgnoreCase));
            var oldValue = current.GetValueOrDefault(key);
            if (field is not null && !ValuesEqual(oldValue, value))
            {
                changes.Add($"{field.Label}：{ValueToString(oldValue)}-->{ValueToString(value)}<BR>");
                fieldChanges.Add(new AuditFieldChange(field.Key, ValueToString(oldValue), ValueToString(value), null));
            }
        }
        await auditWriter.WriteEventAsync(connection, transaction, definition.ModuleId, string.Join(',', keyValues), "UPDATE",
            changes.Count > 0 ? string.Join("", changes) : "修改记录", userId, "WORKBENCH_RECORD", result: 1, fieldChanges, token);
        if (idempotencyKey is not null)
        {
            await idempotency.CompleteAsync(connection, transaction, idempotencyKey, SerializeResultKey(keyValues), false, token);
        }
        await FinishAsync(transaction, dryRun, token);
        logger.LogInformation("统一表单修改 module={ModuleId} master={Master} key={Key} dryRun={DryRun}",
            definition.ModuleId, definition.MasterTable, string.Join(',', keyValues), dryRun);
        IReadOnlyList<SaveWarning>? updateWarnings = updateSuggestionWarnings.Count > 0 ? updateSuggestionWarnings : null;
        // 预演到此为止：自动批核在提交之后执行（自带事务），回滚后执行它就会真的生效。
        if (dryRun)
        {
            return RecordSaveResult.Success(keyValues, updateWarnings);
        }
        if (definition.AutoApprove)
        {
            // 「保存即批核」对新增与修改同口径：未批核的单据（例如上次自动批核失败、
            // 或启用自动批核之前建立的草稿）在下一次保存时补上批核生效；
            // 经办人取当前编辑人，已批核单据本就被编辑守卫挡住，故这里不会重复累计效果。
            var autoResult = await approvalService.AutoApproveAsync(definition, keyValues, employeeName, userId, token);
            if (autoResult.Status != RecordAccessStatus.Ok)
            {
                logger.LogWarning("自动批核失败（修改） module={ModuleId} key={Key} code={Code} message={Message}",
                    definition.ModuleId, string.Join(',', keyValues), autoResult.ErrorCode, autoResult.ErrorMessage);
                updateWarnings = [.. updateWarnings ?? [], new SaveWarning("AUTO_APPROVE_FAILED",
                    $"已保存，但自动批核失败：{autoResult.ErrorMessage ?? autoResult.ErrorCode ?? "未知原因"}")];
            }
        }
        return RecordSaveResult.Success(keyValues, updateWarnings);
    }

    /// <summary>删除记录；<paramref name="dryRun"/> 语义与 <see cref="CreateRecordAsync"/> 一致（跑完即回滚）。</summary>
    public async Task<RecordSaveResult> DeleteRecordAsync(
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> keyValues,
        string userId,
        string? dataFilter,
        string? idempotencyKey,
        CancellationToken token,
        bool dryRun = false)
    {
        idempotencyKey = NormalizeIdempotencyKey(idempotencyKey);
        await using var connection = CreateConnection();
        await connection.OpenAsync(token);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(token);
        if (idempotencyKey is not null && !dryRun)
        {
            var existing = await idempotency.TryClaimAsync(connection, transaction, idempotencyKey, definition.ModuleId, "DELETE", token);
            if (existing is { ResultKey: not null })
            {
                await transaction.CommitAsync(token);
                return RecordSaveResult.Success(ParseResultKey(existing.ResultKey));
            }
        }

        var pkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, definition.MasterTable, token);
        if (pkColumns.Count != keyValues.Count)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.KeyMismatch, "RECORD_KEY_MISMATCH", "主键数量与模块主键不匹配。");
        }
        if (!await WorkbenchSql.RowExistsAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.NotFound, "RECORD_NOT_FOUND", "记录不存在。");
        }
        // Target record must be within the module contract before deletion
        if (!scopeFilter.TryBuildRecordScopePredicate(definition, dataFilter, out var scopePredicate, out var scopeParameters))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.FilterUnsupported, ApiErrorCodes.DataFilterUnsupported, "当前数据过滤条件尚不支持，已拒绝执行。");
        }
        if (!string.IsNullOrWhiteSpace(scopePredicate)
            && !await WorkbenchSql.RecordInScopeAsync(connection, transaction, definition.MasterTable, pkColumns, keyValues, scopePredicate, scopeParameters, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.OutOfScope, "RECORD_OUT_OF_SCOPE", "目标记录不在当前用户数据范围内。");
        }
        // 删除补偿守卫：结案单据/已批核有副作用单据禁止删除
        var guard = await approvalService.EnsureDeletionAllowedAsync(connection, transaction, definition, keyValues, token);
        if (guard is not null)
        {
            return guard;
        }
        // 在途流程守卫：流程审批中的单据禁止删除（防止留下孤儿流程实例与在途任务）
        var deleteKeyCondition = WorkbenchKeyCondition.Build(pkColumns, keyValues);
        if (await WorkflowEngine.HasActiveFlowAsync(connection, transaction, definition.ModuleId, deleteKeyCondition, token))
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "FLOW_IN_PROGRESS_DELETE_FORBIDDEN",
                "记录流程正在审批中，禁止删除（请先撤回流程）。");
        }
        // 删除前校验目录（DELETE 阶段）：主档里的受保护行（如库位哨兵行）要在这里拦下。
        if (await effectEngine.ValidateStageAsync(connection, transaction, definition, EffectEvent.Delete, keyValues, token) is { } deleteValidation)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "BUSINESS_VALIDATION_FAILED", deleteValidation);
        }
        foreach (var detailTable in EffectiveDetailTables(definition))
        {
            var fkColumns = DetailForeignKeyColumns(detailTable, pkColumns);
            await WorkbenchSql.DeleteDetailRowsAsync(connection, transaction, detailTable.TableId, fkColumns, keyValues, token);
        }
        // 从属行处置：仓库这类主档的自动生成从属行（库位哨兵行）在**未被库存使用**时随宿主清理，
        // 已被使用时在这里以可读码拦下——否则外键冲突会冒泡成 500（见 WorkbenchDeleteCascades）。
        if (WorkbenchDeleteCascades.HasRule(definition.MasterTable)
            && await WorkbenchDeleteCascades.PrepareAsync(connection, transaction, definition.MasterTable, keyValues, token) is { } cascadeRefusal)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, cascadeRefusal.Code, cascadeRefusal.Message);
        }
        // 单据删除时一并清掉来源记忆，避免留下指向已删单据的孤儿行。
        await FormChooserSourceMemo.DeleteDocumentAsync(connection, transaction, definition.ModuleId, FormChooserSourceMemo.SerializeKey(keyValues), token);
        var where = string.Join(" AND ", pkColumns.Select((column, index) => $"[{column}]=@k{index}"));
        await using var command = new SqlCommand($"DELETE FROM dbo.[{definition.MasterTable}] WHERE {where};", connection, transaction);
        WorkbenchSql.AddKeyParameters(command, pkColumns, keyValues);
        int affected;
        try
        {
            affected = await command.ExecuteNonQueryAsync(token);
        }
        // 仍被外键拦下（例如主档被业务单据引用）：同属用户可预期的输入问题，转成可读 400 而不是 500。
        catch (SqlException ex) when (WriteFailureTranslator.IsExpectedWriteFailure(ex))
        {
            var deleteFailure = WriteFailureTranslator.Translate(ex, definition.MasterTable);
            logger.LogWarning(ex, "统一表单删除被拒 module={ModuleId} table={Table} code={Code}",
                definition.ModuleId, definition.MasterTable, deleteFailure.Code);
            return RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, deleteFailure.Code, deleteFailure.Message, [deleteFailure]);
        }
        if (affected == 0)
        {
            return RecordSaveResult.Failed(RecordAccessStatus.NotFound, "RECORD_NOT_FOUND", "记录不存在。");
        }
        await auditWriter.WriteEventAsync(connection, transaction, definition.ModuleId, string.Join(',', keyValues),
            "DELETE", "删除记录", userId, "WORKBENCH_RECORD", result: 1, fieldChanges: null, token);
        if (idempotencyKey is not null)
        {
            await idempotency.CompleteAsync(connection, transaction, idempotencyKey, SerializeResultKey(keyValues), false, token);
        }
        await FinishAsync(transaction, dryRun, token);
        logger.LogInformation("统一表单删除 module={ModuleId} master={Master} key={Key} dryRun={DryRun}",
            definition.ModuleId, definition.MasterTable, string.Join(',', keyValues), dryRun);
        return RecordSaveResult.Success(keyValues);
    }

    /// <summary>
    /// 写路径的统一收尾：常规提交；预演则**无条件回滚**——预演跑的是同一条路径、
    /// 同一个事务，因此单号序列、效果链与状态翻转的结果与真实执行一致，只是不留下任何痕迹。
    /// </summary>
    private static async Task FinishAsync(SqlTransaction transaction, bool dryRun, CancellationToken token)
    {
        if (dryRun)
        {
            await transaction.RollbackAsync(token);
            return;
        }
        await transaction.CommitAsync(token);
    }

    /// <summary>
    /// 保存期效果的明细兜底判定：某张明细表声明"无明细不可保存"且调用方对该表提交了空明细时，
    /// 效果动作可能已经把明细派生出来了（见 DetailGeneratorKeys）。效果跑完后该明细表仍为空才判失败，
    /// 语义是"保存结束时这张明细表必须有明细"，而不是"调用方必须提交明细"。
    /// 仅对声明了明细生成者的模块生效，其它模块仍在 SaveDetailsAsync 里就地拒绝。
    /// </summary>
    private async Task<IReadOnlyList<FieldError>?> DetailRequirementAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        IReadOnlyList<string> pkColumns,
        IReadOnlyList<string> keyValues,
        IReadOnlyList<DetailTableSaveRequest>? detailSections,
        CancellationToken token)
    {
        if (detailSections is not { Count: > 0 })
            return null;
        var detailTables = EffectiveDetailTables(definition);
        var generatesDetailRows = effectEngine.GeneratesDetailRows(definition);
        foreach (var section in detailSections)
        {
            if (section.Rows is not { Count: 0 })
                continue;
            var table = detailTables.FirstOrDefault(item => item.TableId.Equals(section.TableId, StringComparison.OrdinalIgnoreCase));
            if (table is null)
                continue;
            if (EmptyDetailPolicyFor(table.DetailNoSave, generatesDetailRows) != EmptyDetailPolicy.RejectAfterEffects)
                continue;
            var fkColumns = DetailForeignKeyColumns(table, pkColumns);
            if (await WorkbenchSql.HasDetailRowsAsync(connection, transaction, table.TableId, fkColumns, keyValues, token))
                continue;
            return [new FieldError("", "该模块无明细资料不可保存。", "DETAIL_REQUIRED", Table: table.TableId)];
        }
        return null;
    }


    /// <summary>提交了空明细时，模块的"无明细不可保存"该如何处置。</summary>
    internal enum EmptyDetailPolicy
    {
        /// <summary>模块不要求明细：按显式清空处理。</summary>
        Clear,

        /// <summary>要求明细，且没有任何东西会派生明细：就地拒绝。</summary>
        Reject,

        /// <summary>要求明细，但保存期效果会派生明细：把判定推到效果执行之后。</summary>
        RejectAfterEffects,
    }

    /// <summary>
    /// "无明细不可保存"的判定时点。声明了明细生成者的模块不能就地拒绝，否则生成者永远
    /// 跑不到（保存路径先于效果链判定）；此时判据后移为"保存结束时明细表必须有行"。
    /// </summary>
    internal static EmptyDetailPolicy EmptyDetailPolicyFor(bool detailNoSave, bool generatesDetailRows) =>
        !detailNoSave ? EmptyDetailPolicy.Clear
        : generatesDetailRows ? EmptyDetailPolicy.RejectAfterEffects
        : EmptyDetailPolicy.Reject;

    /// <summary>
    /// 明细侧失败的统一出口。"模块根本收不下明细"与"明细逐行校验没过"是两类问题：
    /// 前者是结构不匹配（多半是模块改配或调用方用错端点），后者是数据本身不合法。
    /// 用不同错误码区分，调用方不必解析明细列表就知道该找谁。
    /// </summary>
    private static RecordSaveResult DetailFailure(IReadOnlyList<FieldError> errors) =>
        errors.Count == 1 && errors[0].Code == "DETAIL_NOT_SUPPORTED"
            ? RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "DETAIL_NOT_SUPPORTED",
                errors[0].Message, errors)
            : RecordSaveResult.Failed(RecordAccessStatus.ValidationFailed, "VALIDATION_FAILED",
                "明细数据校验未通过。", errors);

    /// <summary>一张明细表的保存结果：RowKeys 按提交行下标对齐（未写入的行占位 null）。</summary>
    private sealed record DetailTableOutcome(string TableId, IReadOnlyList<string?> RowKeys);

    /// <summary>
    /// 明细保存结果：Errors 非空即失败；Tables 仅包含本次实际提交（Rows 非 null）的明细表。
    /// null 表示"本次未提交任何明细表"（既有明细行未被触碰，相关记忆保持原样）。
    /// </summary>
    private sealed record DetailSaveOutcome(IReadOnlyList<FieldError>? Errors, IReadOnlyList<DetailTableOutcome>? Tables);

    private async Task<DetailSaveOutcome> SaveDetailsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> pkColumns,
        IReadOnlyList<string> keyValues,
        IReadOnlyDictionary<string, object?> masterValues,
        IReadOnlyList<DetailTableSaveRequest>? detailSections,
        string employeeName,
        bool isNew,
        CancellationToken token)
    {
        // Absent details and an explicitly empty detail list mean different things: an
        // update that only touches master fields must leave existing detail rows alone,
        // while an empty list is the caller asking to clear (or, on modules that require
        // details, a rejected save). Collapsing the two would silently wipe details.
        if (detailSections is null)
        {
            return new(null, null);
        }
        var detailTables = EffectiveDetailTables(definition);
        if (detailTables.Count == 0)
        {
            // 模块收不下明细时，把提交上来的明细静默丢掉会返回一个"成功"的假象——调用方以为
            // 明细已保存，实际什么都没写。纯主表模块允许省略明细（null 或空数组），但不允许
            // 提交了明细还被无声丢弃。
            return detailSections.Any(section => section.Rows is { Count: > 0 })
                ? new([new FieldError("", "该模块没有明细资料，不能提交明细。", "DETAIL_NOT_SUPPORTED")], null)
                : new(null, []);
        }
        var unknown = detailSections.FirstOrDefault(section =>
            !detailTables.Any(table => table.TableId.Equals(section.TableId, StringComparison.OrdinalIgnoreCase)));
        if (unknown is not null)
        {
            return new([new FieldError("", $"该模块没有明细表：{unknown.TableId}。", "DETAIL_NOT_SUPPORTED")], null);
        }
        var outcomes = new List<DetailTableOutcome>(detailSections.Count);
        foreach (var section in detailSections)
        {
            // Rows 为 null 表示本次不触碰该表明细（修改主表时保持既有明细行）
            if (section.Rows is null)
            {
                continue;
            }
            var detailTable = detailTables.First(table => table.TableId.Equals(section.TableId, StringComparison.OrdinalIgnoreCase));
            var outcome = await SaveDetailTableAsync(connection, transaction, definition, form, pkColumns, keyValues,
                masterValues, detailTable, section, employeeName, isNew, token);
            if (outcome.Errors is not null)
            {
                return new(outcome.Errors, null);
            }
            outcomes.Add(new DetailTableOutcome(detailTable.TableId, outcome.RowKeys ?? []));
        }
        return new(null, outcomes);
    }

    private async Task<(IReadOnlyList<FieldError>? Errors, IReadOnlyList<string?>? RowKeys)> SaveDetailTableAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> pkColumns,
        IReadOnlyList<string> keyValues,
        IReadOnlyDictionary<string, object?> masterValues,
        WorkbenchDetailTableDefinition detailTable,
        DetailTableSaveRequest section,
        string employeeName,
        bool isNew,
        CancellationToken token)
    {
        var tableId = detailTable.TableId;
        var fkColumns = DetailForeignKeyColumns(detailTable, pkColumns);
        var submittedRows = section.Rows ?? [];
        var detailFields = DetailFormFields(form, tableId);
        if (detailFields.Count == 0)
        {
            return submittedRows.Count == 0
                ? (null, [])
                : ([new FieldError("", "该模块的明细字段未开放，无法保存明细。", "DETAIL_NOT_SUPPORTED", Table: tableId)], null);
        }
        if (submittedRows.Count == 0)
        {
            // 明细可以由保存期的效果动作自行派生（如盘点单按库区范围展开明细）。此时
            // "调用方没提交明细"不等于"这张单据最终没有明细"，不能在这里直接拒绝——
            // 真正的判据是效果跑完后明细表里有没有行，由 DetailRequirementAsync 复核。
            if (EmptyDetailPolicyFor(detailTable.DetailNoSave, effectEngine.GeneratesDetailRows(definition))
                == EmptyDetailPolicy.Reject)
            {
                return ([new FieldError("", "该模块无明细资料不可保存。", "DETAIL_REQUIRED", Table: tableId)], null);
            }
            await WorkbenchSql.DeleteDetailRowsAsync(connection, transaction, tableId, fkColumns, keyValues, token);
            return (null, []);
        }

        // 判据读的是**补齐后的主表值**（调用方在此之前已按 MasterDerivedColumnFiller 补齐只读联动列）：
        // 这些列前端不会提交，但"有明细就必须有值"的语义不变，确实没有值的仍在这里拒绝。
        if (!string.IsNullOrWhiteSpace(detailTable.DetailNoFields))
        {
            // 只校验**主表录入面上真实存在的字段**。DETAIL_NO_FIELDS 是随模块一起维护的历史元数据，
            // 里面可能留着本模块录入面根本没有的键——典型是会计日记帐（3203）的 ACCOUNT_ID：
            // 建库基线与参考系统表头都没有科目列，科目只在明细行上。这类键用户无从满足，
            // 逐键校验会把"加明细"变成死结。前端 addDetailRow 已按同一口径取交集（LESSONS L98），
            // 服务端必须同源——否则界面放行了、保存仍被拒。
            var entryKeys = new HashSet<string>(
                form.MasterFields.Where(field => field.IsVisible).Select(field => field.Key),
                StringComparer.OrdinalIgnoreCase);
            var missing = detailTable.DetailNoFields.Split(';', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
                .Where(entryKeys.Contains)
                .Where(field => !masterValues.TryGetValue(field, out var value) || value is null || value is string text && string.IsNullOrWhiteSpace(text))
                .ToList();
            if (missing.Count > 0)
            {
                return (missing.Select(field => new FieldError(field, "新增明细前必须填写该主表字段。", "DETAIL_NO_FIELDS_MISSING", Table: tableId)).ToList(), null);
            }
        }

        var detailIdentity = await WorkbenchSql.GetIdentityColumnsAsync(connection, transaction, tableId, token);
        var errors = new List<FieldError>();
        var rows = new List<Dictionary<string, object?>>();
        // 金额精度跟单据币别走（ADR-037）：整单取一次，明细行沿用主表币别
        var (amountDecimals, amountRounding) = await CurrencyPrecision.ReadAsync(
            connection,
            transaction,
            masterValues.TryGetValue("CURR_ID", out var documentCurr) ? Convert.ToString(documentCurr) : null,
            token);
        // 数量精度跟计量单位走（ADR-037）：整表 27 行，一次载入比逐行查库划算
        var unitPrecisions = await LoadUnitPrecisionsAsync(connection, transaction, token);
        for (var rowIndex = 0; rowIndex < submittedRows.Count; rowIndex++)
        {
            var rowUnitId = submittedRows[rowIndex].TryGetValue("UNIT_ID", out var unitValue) ? unitValue?.Trim() : null;
            var quantityDecimals = rowUnitId is not null && unitPrecisions.TryGetValue(rowUnitId, out var unitDp)
                ? unitDp
                : (int?)null;
            var validation = RecordPayloadValidator.ValidateSubmitted(
                detailFields, submittedRows[rowIndex], amountDecimals, quantityDecimals);
            // Detail row errors carry the table and row index so the front end can locate the exact row
            errors.AddRange(validation.Errors.Select(error => error with { RowIndex = rowIndex, Table = tableId }));
            var row = new Dictionary<string, object?>(validation.Converted, StringComparer.OrdinalIgnoreCase);
            RecordPayloadValidator.ApplyDefaults(detailFields, row);
            // 明细中未提供的字段，若主表存在同名值（如 CURR_ID/CURR_RATE/TAX_ID），由服务端从主表带入
            foreach (var detailField in detailFields)
            {
                if (row.ContainsKey(detailField.Key))
                {
                    continue;
                }
                if (masterValues.TryGetValue(detailField.Key, out var masterValue) && masterValue is not null)
                {
                    row[detailField.Key] = masterValue;
                }
            }
            for (var i = 0; i < fkColumns.Count; i++)
            {
                var pkField = detailFields.FirstOrDefault(field => field.Key.Equals(fkColumns[i], StringComparison.OrdinalIgnoreCase));
                if (pkField is null)
                {
                    errors.Add(new FieldError(fkColumns[i], "明细表缺少主表关联字段。", "MASTER_KEY_NOT_IN_DETAIL", rowIndex, tableId));
                    continue;
                }
                if (RecordPayloadValidator.TryConvert(pkField.DataType, keyValues[i], out var keyValue))
                {
                    row[fkColumns[i]] = keyValue;
                }
            }
            // 服务端复算明细行金额（金额以服务端为权威）
            RecalculateDetailAmounts(detailFields, row, masterValues, amountDecimals, amountRounding);
            rows.Add(row);
        }
        // 回传的既有项次必须互不相同：同一行身份被用两次会让第二行撞主键（库层拒绝外，先给可读的 400）
        if (section.Serials is not null)
        {
            var seenSerials = new HashSet<int>();
            for (var index = 0; index < section.Serials.Count && index < rows.Count; index++)
            {
                if (!int.TryParse(section.Serials[index]?.Trim(), out var serial) || serial <= 0)
                {
                    continue;
                }
                if (!seenSerials.Add(serial))
                {
                    return ([new FieldError("SERIAL_NO", "明细项次重复，无法保存。", "DUPLICATE_DETAIL_SERIAL", index, tableId)], null);
                }
            }
        }
        RecordPayloadValidator.AssignSerialNumbers(rows, detailFields, section.Serials);
        // 引用来源带出的**成本/输入列**（如应付明细的对账单价）必须先于金额复算补齐：
        // 复算按 QTY×PRICE 算金额，先算后补会让金额丢掉刚带出来的单价。补齐是服务端的事——
        // 这些列在界面上仍是只读，客户端构造请求也提交不进来。
        var referenceError = await DetailReferenceColumnFiller.FillAsync(
            connection, transaction, tableId, detailFields, rows, token);
        if (referenceError is not null)
        {
            return ([referenceError with { Table = referenceError.Table ?? tableId }], null);
        }
        foreach (var row in rows)
        {
            RecalculateDetailAmounts(detailFields, row, masterValues, amountDecimals, amountRounding);
        }
        // 应收货款单（170101）等引用单据的明细：金额/数量从送货（退货）单明细带出
        await FillReferencedAmountsAsync(connection, transaction, detailFields, rows, token);
        for (var rowIndex = 0; rowIndex < rows.Count; rowIndex++)
        {
            errors.AddRange(RecordPayloadValidator.CheckRequiredAndRegex(detailFields, rows[rowIndex])
                .Select(error => error with { RowIndex = rowIndex, Table = tableId }));
        }
        if (errors.Count == 0)
        {
            errors.AddRange((await ReferenceGuardService.ValidateRowsAsync(connection, transaction, detailFields, rows, token))
                .Select(error => error.Table is null ? error with { Table = tableId } : error));
        }
        if (errors.Count > 0)
        {
            return (errors, null);
        }

        if (DetailDuplicateGuard.FindDuplicate(detailFields, rows) is { } duplicateRow)
        {
            return ([duplicateRow with { Table = tableId }], null);
        }

        await WorkbenchSql.DeleteDetailRowsAsync(connection, transaction, tableId, fkColumns, keyValues, token);
        var detailPhysical = await WorkbenchSql.GetPhysicalColumnsAsync(connection, transaction, tableId, token);
        // 明细行键取自明细表主键列（含主表键与行号列）：来源记忆按它定位，行增删后不会串行。
        // 行键**按提交下标对齐**（未写入的行占位 null），否则跳过的行会让后续行的记忆记到别人身上。
        var detailPkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, tableId, token);
        var rowKeys = new List<string?>(rows.Count);
        for (var rowIndex = 0; rowIndex < rows.Count; rowIndex++)
        {
            var row = rows[rowIndex];
            var fillErrors = await FillServerColumnsAsync(connection, transaction, tableId, detailFields, row, employeeName, isNew, token);
            if (fillErrors.Count > 0)
            {
                return (fillErrors.Select(error => error with { RowIndex = rowIndex, Table = tableId }).ToList(), null);
            }
            var detailFormKeys = detailFields.Where(field => !field.IsVirtual && row.ContainsKey(field.Key) && !detailIdentity.Contains(field.Key)).Select(field => field.Key).ToList();
            var detailColumns = BuildInsertColumns(detailFormKeys, row, detailPhysical, detailIdentity);
            if (detailColumns.Count == 0)
            {
                rowKeys.Add(null);
                continue;
            }
            try
            {
                await InsertRowAsync(connection, transaction, tableId, detailColumns, row, detailIdentity, token);
            }
            // 明细行被库拒绝（必填列为空 / 编号重复 / 超长 / 外键不存在）属用户可预期的输入问题：
            // 转成带表名与行号的字段级 400，不再穿透成 500，也不把库错误原文透出。
            catch (SqlException ex) when (WriteFailureTranslator.IsExpectedWriteFailure(ex))
            {
                var detailFailure = WriteFailureTranslator.Translate(ex, tableId, rowIndex);
                logger.LogWarning(ex, "明细写入被拒 module={ModuleId} table={Table} row={Row} code={Code}",
                    definition.ModuleId, tableId, rowIndex, detailFailure.Code);
                return ([detailFailure with { Table = detailFailure.Table ?? tableId }], null);
            }
            rowKeys.Add(detailPkColumns.Count == 0
                ? null
                : FormChooserSourceMemo.SerializeKey(detailPkColumns.Select(column => ValueToString(row.GetValueOrDefault(column)))));
        }
        return (null, rowKeys);
    }

    /// <summary>按明细表分区调用档 2「建议位置」填充：输入与输出同形，行仍由各表独立保存。</summary>
    private static async Task<(IReadOnlyList<DetailTableSaveRequest>? Sections, IReadOnlyList<SaveWarning> Warnings)> ApplyDepotLocationSuggestionsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        IReadOnlyList<DetailTableSaveRequest>? sections,
        DepotStockPolicyService depotPolicies,
        CancellationToken token)
    {
        if (sections is not { Count: > 0 })
        {
            return (sections, []);
        }
        var warnings = new List<SaveWarning>();
        var updated = new List<DetailTableSaveRequest>(sections.Count);
        foreach (var section in sections)
        {
            if (section.Rows is not { Count: > 0 })
            {
                updated.Add(section);
                continue;
            }
            var suggestion = await DepotLocationSuggestionService.FillAsync(connection, transaction, definition, section.Rows, depotPolicies, token);
            warnings.AddRange(suggestion.Warnings);
            updated.Add(suggestion.Details is null ? section : section with { Rows = suggestion.Details });
        }
        return (updated, warnings);
    }

    /// <summary>主表派生列「从明细携带」读取的明细行：取模块首张明细表本次提交的行。</summary>
    private static IReadOnlyList<IReadOnlyDictionary<string, string?>>? CarryRowsFor(
        WorkbenchDefinition definition, SaveRecordRequest request)
    {
        if (request.DetailTables is not { Count: > 0 } sections) return null;
        var detailTables = EffectiveDetailTables(definition);
        if (detailTables.Count == 0) return null;
        // 多明细表时把各表本次提交的行合并成同一行集，由联动列规则按物理列存在性决定哪些行作数
        List<IReadOnlyDictionary<string, string?>>? rows = null;
        foreach (var table in detailTables)
        {
            var section = sections.FirstOrDefault(item => item.TableId.Equals(table.TableId, StringComparison.OrdinalIgnoreCase));
            if (section?.Rows is not { Count: > 0 } tableRows) continue;
            rows ??= [];
            rows.AddRange(tableRows);
        }
        return rows;
    }


    /// <summary>引用单据金额带出：明细含 S_R_TYPE/S_R_NO/S_R_SERIAL_NO 时从 COP_SEND_D 读取金额填充。</summary>
    private static async Task FillReferencedAmountsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyList<Dictionary<string, object?>> rows,
        CancellationToken token)
    {
        var hasRef = fields.Any(field => field.Key.Equals("S_R_TYPE", StringComparison.OrdinalIgnoreCase))
            && fields.Any(field => field.Key.Equals("S_R_NO", StringComparison.OrdinalIgnoreCase))
            && fields.Any(field => field.Key.Equals("S_R_SERIAL_NO", StringComparison.OrdinalIgnoreCase));
        if (!hasRef)
        {
            return;
        }
        var fieldSet = fields.Select(field => field.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            if (!row.TryGetValue("S_R_TYPE", out var rawType) || !row.TryGetValue("S_R_NO", out var rawNo)
                || !row.TryGetValue("S_R_SERIAL_NO", out var rawSerial))
            {
                continue;
            }
            var type = Convert.ToString(rawType) ?? "";
            var no = Convert.ToString(rawNo) ?? "";
            var serial = Convert.ToString(rawSerial) ?? "";
            if (type.Length == 0 || no.Length == 0 || serial.Length == 0)
            {
                continue;
            }
            const string sql = """
                SELECT TOP 1 QTY,AMOUNT,AMOUNT_TAX,TAX_SUM
                FROM dbo.COP_SEND_D WITH (NOLOCK)
                WHERE SEND_TYPE=@t AND SEND_NO=@n AND SERIAL_NO=@s;
                """;
            await using var command = new SqlCommand(sql, connection, transaction);
            command.Parameters.Add("@t", SqlDbType.NVarChar, 50).Value = type;
            command.Parameters.Add("@n", SqlDbType.NVarChar, 50).Value = no;
            command.Parameters.Add("@s", SqlDbType.Int).Value = int.TryParse(serial, out var parsed) ? parsed : 0;
            await using var reader = await command.ExecuteReaderAsync(token);
            if (!await reader.ReadAsync(token))
            {
                continue;
            }
            void Fill(string column)
            {
                if (!fieldSet.Contains(column))
                {
                    return;
                }
                row[column] = reader.IsDBNull(reader.GetOrdinal(column)) ? null : reader.GetValue(reader.GetOrdinal(column));
            }
            Fill("QTY");
            Fill("AMOUNT");
            Fill("AMOUNT_TAX");
            Fill("TAX_SUM");
        }
    }

    /// <summary>载入计量单位的小数位，供数量校验使用（ADR-037）。表很小，整表读一次。</summary>
    private static async Task<Dictionary<string, int>> LoadUnitPrecisionsAsync(
        SqlConnection connection, SqlTransaction? transaction, CancellationToken token)
    {
        var map = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        await using var command = new SqlCommand(
            "SELECT UNIT_ID, DECIMAL_PLACES FROM dbo.UNIT", connection, transaction);
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            if (reader.IsDBNull(0) || reader.IsDBNull(1))
            {
                continue;
            }
            map[reader.GetString(0).Trim()] = Convert.ToInt32(reader.GetValue(1));
        }
        return map;
    }

    /// <summary>服务端复算明细行金额（AMOUNT/TAX_SUM/AMOUNT_TAX），覆盖客户端提交值。</summary>
    private static void RecalculateDetailAmounts(
        IReadOnlyList<FormFieldDefinition> fields,
        IDictionary<string, object?> row,
        IReadOnlyDictionary<string, object?> masterValues,
        int amountDecimals,
        MidpointRounding amountRounding)
    {
        var hasAmount = fields.Any(field => field.Key.Equals("AMOUNT", StringComparison.OrdinalIgnoreCase));
        var hasAmountTax = fields.Any(field => field.Key.Equals("AMOUNT_TAX", StringComparison.OrdinalIgnoreCase));
        var hasTaxSum = fields.Any(field => field.Key.Equals("TAX_SUM", StringComparison.OrdinalIgnoreCase));
        if (!hasAmount && !hasAmountTax && !hasTaxSum)
        {
            return;
        }
        var qty = GetDecimal(row, "QTY");
        var price = GetDecimal(row, "PRICE");
        // 无数量/单价的明细行（如预收/预付单按订单冲抵金额）不参与金额重算
        if (qty is null && price is null)
        {
            return;
        }
        var result = AmountCalculator.Calculate(
            qty,
            price,
            GetDecimal(row, "TAX_RATE") ?? GetDecimal(masterValues, "TAX_RATE") ?? 0m,
            row.TryGetValue("TAX_TYPE", out var taxType)
                ? Convert.ToString(taxType)
                : masterValues.TryGetValue("TAX_TYPE", out var masterTaxType) ? Convert.ToString(masterTaxType) : null,
            GetDecimal(row, "REBATE") ?? 100m,
            amountDecimals,
            amountRounding);
        if (hasAmount)
        {
            row["AMOUNT"] = result.Amount;
        }
        if (hasTaxSum)
        {
            row["TAX_SUM"] = result.TaxSum;
        }
        if (hasAmountTax)
        {
            row["AMOUNT_TAX"] = result.AmountTax;
        }
    }

    private static decimal? GetDecimal(IReadOnlyDictionary<string, object?> row, string key)
    {
        return GetDecimal((IDictionary<string, object?>)row, key);
    }

    private static decimal? GetDecimal(IDictionary<string, object?> row, string key)
    {
        if (!row.TryGetValue(key, out var value) || value is null)
        {
            return null;
        }
        return value switch
        {
            decimal d => d,
            double dbl => Convert.ToDecimal(dbl),
            float f => Convert.ToDecimal(f),
            int i => i,
            long l => l,
            _ => decimal.TryParse(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture),
                System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out var parsed) ? parsed : null,
        };
    }

    /// <summary>
    /// 把客户端回传的 `original` 换算成"可与库内值比较的期望值"，并同时带出**物理值**。
    ///
    /// 为什么要两份：读路径（`GetRecordAsync`）末尾会对"选择器同组展示列"（companion）做展示值解析，
    /// 客户端拿到的是解析后的值，而 `ReadRowAsync` 读的是物理列。比较必须用同一视图（L102），
    /// 否则用户什么都没改也会被判 `CONCURRENT_MODIFIED`，刷新也没用。
    ///
    /// 返回值三列：`Key` 字段名、`Expected` 客户端看到并期望的值、`Physical` 库内物理值。
    /// 调用方用 `Expected == Physical` 判断该列能不能下推成 CAS 谓词——被展示解析改写过的列
    /// 不能下推（拿物理值比展示值会制造假冲突），它们由快路径的字段级检查负责。
    /// </summary>
    private async Task<List<(string Key, object? Expected, object? Physical, object? Display)>> ReadComparableOriginalsAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyDictionary<string, string?> original,
        IReadOnlyDictionary<string, object?> current,
        IReadOnlyList<string> keyValues,
        CancellationToken token)
    {
        var comparable = new Dictionary<string, object?>(current, StringComparer.OrdinalIgnoreCase);
        await ResolveChooserDisplaysAsync(
            connection, transaction, definition.ModuleId, definition.MasterTable, form.MasterFields, comparable, keyValues, token);
        // 注意这里**不排除只读列**：只读但带选择器的字段（如由选择器回填的 DEPT_ID/汇率）
        // 是允许提交的（ValidateSubmitted 只拒绝"只读且无选择器"），写入侧也会真的落库。
        // 早先按 `!IsReadonly` 过滤，等于把"能被改的列"排除在并发保护之外——
        // 2908/130105 的丢失更新正是这么漏掉的。虚拟列与服务端持有列仍然排除：
        // 它们的值不由客户端决定，比较没有意义。
        var writable = form.MasterFields
            .Where(field => !field.IsVirtual && !field.ServerFilled && !field.DisplayOnly)
            .ToList();
        var result = new List<(string Key, object? Expected, object? Physical, object? Display)>(original.Count);
        foreach (var (key, raw) in original)
        {
            var field = writable.FirstOrDefault(item => item.Key.Equals(key, StringComparison.OrdinalIgnoreCase));
            if (field is null || !RecordPayloadValidator.TryConvert(field.DataType, raw, out var expected))
            {
                continue;
            }
            // Physical 必须是**列里的真实值**（current 未经展示解析），Display 才是客户端看到的那个。
            // 混用会出两种错：拿展示值当物理值下推 → CAS 永远不匹配（1418 的 ORDER_NO 就栽在这）；
            // 拿物理值当展示值预检 → 用户什么都没改也被判并发冲突。
            result.Add((field.Key, expected, current.GetValueOrDefault(field.Key), comparable.GetValueOrDefault(field.Key)));
        }
        return result;
    }

    /// <summary>
    /// CAS 谓词：把客户端回传的期望值下推成 UPDATE 的 WHERE 条件。
    ///
    /// 这是关闭"检查 → 写入"窗口的关键——预检通过不等于写入时还有效，
    /// 只有让 UPDATE 自己带上"这一行仍是客户端看到的那一版"的条件，才是原子的（L104）。
    ///
    /// 三条排除规则，缺一条就会误伤：
    ///   ① 主键列跳过——键条件已在 WHERE 里；
    ///   ② 被展示解析改写过的列跳过（`Expected != Physical`）——拿物理值比展示值会制造假冲突，
    ///      这类列由快路径的字段级检查负责；
    ///   ③ 值为 null 时用 `IS NULL`，不能拼 `= NULL`（恒为 UNKNOWN，永远不匹配）。
    /// </summary>
    internal static CasPredicate BuildCasPredicate(
        IReadOnlyList<(string Key, object? Expected, object? Physical)> originals,
        IReadOnlyList<string> pkColumns)
    {
        var sql = new System.Text.StringBuilder();
        var parameters = new List<(string Name, object Value)>();
        var keys = new List<string>();
        foreach (var (key, expected, physical) in originals)
        {
            if (pkColumns.Contains(key, StringComparer.OrdinalIgnoreCase))
            {
                continue;
            }
            if (!ValuesEqual(expected, physical))
            {
                continue;
            }
            keys.Add(key);
            if (expected is null)
            {
                // 与 `ValuesEqual` 同口径：null 与"全空白"都算没有值。
                //
                // 只写 `IS NULL` 会漏掉 `nchar` 填充的空串：`nchar(10)` 里存的是十个空格
                // （非 NULL），而 `TryConvert` 把客户端提交的空串转成 null——于是 CAS 拼出
                // `WHERE [PLAN_PERSON] IS NULL`，永远匹配不到，UPDATE 影响 0 行，
                // 用户**一个字都没改**也被判 `CONCURRENT_MODIFIED`。
                //
                // `= N''` 在 SQL Server 的字符语义下会忽略尾随空格，
                // 所以它对 `''`、`'  '`、`N'          '` 都成立，与 IsBlank 一致。
                sql.Append($" AND ([{key}] IS NULL OR [{key}] = N'')");
                continue;
            }
            var name = $"@c{parameters.Count}";
            sql.Append($" AND [{key}]={name}");
            parameters.Add((name, expected));
        }
        return new CasPredicate(sql.ToString(), parameters, keys);
    }

    /// <summary>CAS 谓词的三段产物：SQL 片段、参数、参与下推的列名（供 0 行时定位冲突字段）。</summary>
    internal sealed record CasPredicate(
        string Sql,
        IReadOnlyList<(string Name, object Value)> Parameters,
        IReadOnlyList<string> Keys);

    /// <summary>
    /// 无税维度单据的价税合计：主表有 `AMOUNT_TAX`、明细只有 `AMOUNT`（既无 `AMOUNT_TAX`
    /// 也无 `TAX_SUM`，典型是收款单/付款单）时，价税合计就是金额合计。
    ///
    /// 这一步必须落在 **SAVE 效果链之前**：收款/付款单的冲抵效果用
    /// "实收/实付 = 价税合计 − 折扣 − 冲抵合计"重算结算列，NULL 参与算术结果恒为 NULL，
    /// 会把用户填的实收/实付金额覆盖成空（而前端又把主表价税合计锁成只读，谁都填不上）。
    /// </summary>
    private static async Task FillMasterAmountTaxFromDetailAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        CancellationToken token)
    {
        var detailTables = EffectiveDetailTables(definition);
        if (detailTables.Count == 0 || definition.MasterPkOrder.Count < 2)
        {
            return;
        }
        if (!await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "AMOUNT_TAX", token))
        {
            return;
        }
        // 无税维度：只对"有 AMOUNT 且没有 AMOUNT_TAX/TAX_SUM"的明细表生效；多明细表同口径逐表判定后合并求和。
        var branches = new List<string>();
        foreach (var table in detailTables)
        {
            if (!await WorkbenchSql.ColumnExistsAsync(connection, transaction, table.TableId, "AMOUNT", token)
                || await WorkbenchSql.ColumnExistsAsync(connection, transaction, table.TableId, "AMOUNT_TAX", token)
                || await WorkbenchSql.ColumnExistsAsync(connection, transaction, table.TableId, "TAX_SUM", token))
            {
                continue;
            }
            var keyColumns = DetailForeignKeyColumns(table, definition.MasterPkOrder);
            var fk0 = keyColumns[0];
            var fk1 = keyColumns[1];
            if (!WorkbenchSql.Identifier.IsMatch(table.TableId)
                || !WorkbenchSql.Identifier.IsMatch(fk0)
                || !WorkbenchSql.Identifier.IsMatch(fk1))
            {
                continue;
            }
            branches.Add($"SELECT [{fk0}] AS [{definition.MasterPkOrder[0]}],[{fk1}] AS [{definition.MasterPkOrder[1]}],[AMOUNT] FROM dbo.[{table.TableId}]");
        }
        if (branches.Count == 0)
        {
            return;
        }
        var typeColumn = definition.MasterPkOrder[0];
        var noColumn = definition.MasterPkOrder[1];
        await using var command = new SqlCommand(
            $"""
            UPDATE m SET m.[AMOUNT_TAX]=d.[AMOUNT]
            FROM dbo.[{definition.MasterTable}] m
            INNER JOIN (
                SELECT [{typeColumn}],[{noColumn}],SUM([AMOUNT]) AS [AMOUNT]
                FROM ({string.Join(" UNION ALL ", branches)}) u
                GROUP BY [{typeColumn}],[{noColumn}]
            ) d
              ON m.[{typeColumn}]=d.[{typeColumn}] AND m.[{noColumn}]=d.[{noColumn}];
            """, connection, transaction);
        await command.ExecuteNonQueryAsync(token);
    }

    /// <summary>
    /// 主表金额汇总与余额字段初始化（明细聚合 + PREPAY/RECEIVE 余额）。
    /// 汇总列**不在此处枚举**：由 <see cref="MasterAmountRollup"/> 按「同名 + 同类型 + 金额角色」
    /// 从元数据发现，与动作、批核/解批的收尾路径共用同一实现；这里只负责整表重算与余额列初始化。
    /// 金额的唯一真源是明细行，明细行异币别不做折算——主表只把它加起来。
    /// </summary>
    private static async Task RecalculateMasterAmountsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        CancellationToken token)
    {
        var detailTables = EffectiveDetailTables(definition);
        if (detailTables.Count == 0 || definition.MasterPkOrder.Count < 2)
        {
            return;
        }
        await MasterAmountRollup.ApplyAsync(connection, transaction, definition.MasterTable,
            detailTables, definition.MasterPkOrder, keyValues: null, token);
        if (await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "PREPAY_AMOUNT", token)
            && await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "AMOUNT", token))
        {
            await using var prepay = new SqlCommand(
                $"UPDATE dbo.[{definition.MasterTable}] SET PREPAY_AMOUNT=ISNULL(PREPAY_AMOUNT,ISNULL(AMOUNT,0));",
                connection, transaction);
            await prepay.ExecuteNonQueryAsync(token);
        }
        if (await WorkbenchSql.ColumnExistsAsync(connection, transaction, definition.MasterTable, "RECEIVE_AMOUNT", token))
        {
            await using var receive = new SqlCommand(
                $"UPDATE dbo.[{definition.MasterTable}] SET RECEIVE_AMOUNT=ISNULL(RECEIVE_AMOUNT,0);",
                connection, transaction);
            await receive.ExecuteNonQueryAsync(token);
        }
    }

    private static async Task<int?> InsertRowAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        string table,
        IReadOnlyList<string> columns,
        IReadOnlyDictionary<string, object?> values,
        IReadOnlyList<string> identityColumns,
        CancellationToken token)
    {
        var columnList = string.Join(',', columns.Select(column => $"[{column}]"));
        var parameters = string.Join(',', columns.Select((_, index) => $"@v{index}"));
        var sql = $"INSERT INTO dbo.[{table}] ({columnList}) VALUES ({parameters});";
        await using var command = new SqlCommand(sql, connection, transaction);
        for (var i = 0; i < columns.Count; i++)
        {
            command.Parameters.AddWithValue($"@v{i}", WorkbenchSql.NormalizeDbValue(values[columns[i]]));
        }
        if (identityColumns.Count > 0)
        {
            command.CommandText += " SELECT SCOPE_IDENTITY();";
            return Convert.ToInt32(await command.ExecuteScalarAsync(token));
        }
        await command.ExecuteNonQueryAsync(token);
        return null;
    }

    /// <summary>
    /// INSERT 列清单 = 表单字段（维持有序）∪ 服务端持有值的物理列。
    /// 表单隐藏的审计/归属列（FillServerColumns/回填已写入 values）按物理存在补回，
    /// 否则 baseline-NOT NULL 列保存即 500；非表单、非物理的键（幽灵/串表）一律排除；
    /// 自增列排除；附加列按名排序保证语句稳定可测。
    /// </summary>
    internal static IReadOnlyList<string> BuildInsertColumns(
        IReadOnlyList<string> formKeys,
        IReadOnlyDictionary<string, object?> values,
        ISet<string> physicalColumns,
        IReadOnlyList<string> identityColumns)
    {
        var ordered = new List<string>(formKeys.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var key in formKeys)
        {
            if (seen.Add(key))
            {
                ordered.Add(key);
            }
        }
        var extras = values.Keys
            .Where(key => !seen.Contains(key)
                && !identityColumns.Contains(key, StringComparer.OrdinalIgnoreCase)
                && physicalColumns.Contains(key)
                && WorkbenchSql.Identifier.IsMatch(key))
            .OrderBy(key => key, StringComparer.OrdinalIgnoreCase)
            .ToList();
        ordered.AddRange(extras);
        return ordered;
    }

    private async Task<IReadOnlyList<FieldError>> FillServerColumnsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        string table,
        IReadOnlyList<FormFieldDefinition> fields,
        IDictionary<string, object?> values,
        string employeeName,
        bool isNew,
        CancellationToken token)
    {
        var now = DateTime.Now;
        var audit = isNew
            ? new (string Name, object Value)[] { ("CREATED_BY", employeeName), ("CREATED_TIME", now), ("MODIFIED_BY", employeeName), ("MODIFIED_TIME", now) }
            : new (string Name, object Value)[] { ("MODIFIED_BY", employeeName), ("MODIFIED_TIME", now) };
        foreach (var item in audit)
        {
            if (await WorkbenchSql.ColumnExistsAsync(connection, transaction, table, item.Name, token))
            {
                values[item.Name] = item.Value;
            }
        }
        var errors = new List<FieldError>();
        foreach (var field in fields.Where(field => field.ServerFilled && !values.ContainsKey(field.Key) && !RecordPayloadValidator.IsAuditColumn(field.Key)))
        {
            if (!string.IsNullOrWhiteSpace(field.DefaultValue) && RecordPayloadValidator.TryConvert(field.DataType, field.DefaultValue, out var defaulted))
            {
                values[field.Key] = defaulted;
                continue;
            }
            logger.LogWarning("服务端必填字段无填充规则且无默认值 table={Table} field={Field}", table, field.Key);
        }
        return errors;
    }

    /// <summary>保存收款/付款单的预收/预付冲抵关联表（COP_RECEIPT_PREPAY / PUR_PAY_PREPAY）。</summary>
    private static async Task SavePrepayOffsetsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        ModuleBusinessRule? rule,
        IReadOnlyList<string> pkColumns,
        IReadOnlyList<string> keyValues,
        IReadOnlyList<PrepayOffsetRequest>? offsets,
        CancellationToken token)
    {
        if (rule?.PrepayOffsetTable is not { } table || pkColumns.Count < 2)
        {
            return;
        }
        var typeColumn = pkColumns[0];
        var noColumn = pkColumns[1];
        await using var delete = new SqlCommand(
            $"DELETE FROM dbo.[{table}] WHERE [{typeColumn}]=@t AND [{noColumn}]=@n", connection, transaction);
        delete.Parameters.Add("@t", SqlDbType.NVarChar, 50).Value = keyValues[0];
        delete.Parameters.Add("@n", SqlDbType.NVarChar, 50).Value = keyValues[1];
        await delete.ExecuteNonQueryAsync(token);
        if (offsets is null)
        {
            return;
        }
        var serial = 1;
        foreach (var offset in offsets)
        {
            await using var insert = new SqlCommand(
                $"""
                INSERT INTO dbo.[{table}] ([{typeColumn}],[{noColumn}],SERIAL_NO,PREPAY_TYPE,PREPAY_NO,AMOUNT,PREPAY_AMOUNT)
                VALUES (@t,@n,@serial,@pt,@pn,@amount,@prepayAmount);
                """, connection, transaction);
            insert.Parameters.Add("@t", SqlDbType.NVarChar, 50).Value = keyValues[0];
            insert.Parameters.Add("@n", SqlDbType.NVarChar, 50).Value = keyValues[1];
            insert.Parameters.Add("@serial", SqlDbType.Int).Value = serial;
            insert.Parameters.Add("@pt", SqlDbType.NVarChar, 50).Value = offset.Type;
            insert.Parameters.Add("@pn", SqlDbType.NVarChar, 50).Value = offset.No;
            insert.Parameters.Add("@amount", SqlDbType.Decimal).Value = (object?)offset.Amount ?? DBNull.Value;
            insert.Parameters.Add("@prepayAmount", SqlDbType.Decimal).Value = offset.PrepayAmount;
            await insert.ExecuteNonQueryAsync(token);
            serial++;
        }
    }

    /// <summary>
    /// 记录「本次提交里用户选过的来源」，供读取回显决定用哪个来源解析同组伴生字段。
    /// 只写本次提交涉及的字段：主表逐字段替换；明细按「明细表 × 行键」增删（行已不存在的记忆一并清理）。
    /// 未携带来源时不触碰既有记忆——其它调用方与未重选来源的编辑保存行为不变。
    /// </summary>
    private async Task WriteChooserSourceMemoAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        WorkbenchDefinition definition,
        FormDefinition form,
        IReadOnlyList<string> keyValues,
        IReadOnlyList<DetailTableOutcome>? detailOutcomes,
        SaveRecordRequest request,
        string employeeName,
        CancellationToken token)
    {
        if (request.ChooserSources is null && request.DetailTables is not { Count: > 0 })
        {
            return;
        }
        var masterKeyValues = FormChooserSourceMemo.SerializeKey(keyValues);
        if (!FormChooserSourceMemo.KeyFits(masterKeyValues))
        {
            logger.LogWarning("来源记忆跳过：单据键超出列宽 module={ModuleId} key={Key}", definition.ModuleId, masterKeyValues);
            return;
        }
        var masterEntries = new List<(string Field, string KeyValues, int Serial)>();
        if (request.ChooserSources is not null)
        {
            foreach (var (fieldKey, serial) in request.ChooserSources)
            {
                if (TryResolveRememberedSource(form.MasterFields, fieldKey, serial, out var field))
                {
                    masterEntries.Add((field!.Key, masterKeyValues, serial));
                }
            }
        }

        await ReplaceMemoEntriesAsync(connection, transaction, definition.ModuleId, definition.MasterTable, masterEntries, masterKeyValues, employeeName, token);
        if (detailOutcomes is not { Count: > 0 } || request.DetailTables is not { Count: > 0 } sections)
        {
            return;
        }
        foreach (var outcome in detailOutcomes)
        {
            var section = sections.FirstOrDefault(item => item.TableId.Equals(outcome.TableId, StringComparison.OrdinalIgnoreCase));
            if (section?.ChooserSources is null)
            {
                continue;
            }
            var detailFields = DetailFormFields(form, outcome.TableId);
            var detailRowKeys = outcome.RowKeys;
            var detailEntries = new List<(string Field, string KeyValues, int Serial)>();
            for (var index = 0; index < section.ChooserSources.Count && index < detailRowKeys.Count; index++)
            {
                // 未写入的行（占位 null）没有行键可记，跳过；下标仍与提交行对齐
                if (section.ChooserSources[index] is not { } rowSources || detailRowKeys[index] is not { } rowKey
                    || !FormChooserSourceMemo.KeyFits(rowKey))
                {
                    continue;
                }
                foreach (var (fieldKey, serial) in rowSources)
                {
                    if (TryResolveRememberedSource(detailFields, fieldKey, serial, out var field))
                    {
                        detailEntries.Add((field!.Key, rowKey, serial));
                    }
                }
            }
            // 明细行整体重写：清理已不存在行的记忆，避免记忆指向不存在的明细行。
            var live = detailRowKeys.Where(key => key is not null).Select(key => key!).ToHashSet(StringComparer.Ordinal);
            var existing = await FormChooserSourceMemo.ReadAsync(connection, transaction, definition.ModuleId, outcome.TableId, masterKeyValues, token);
            var stale = existing.Keys
                .Select(FormChooserSourceMemo.ParseEntryKey)
                .Where(entry => !live.Contains(entry.KeyValues))
                .ToList();
            if (stale.Count > 0)
            {
                await FormChooserSourceMemo.DeleteEntriesAsync(connection, transaction, definition.ModuleId, outcome.TableId, stale, token);
            }
            await ReplaceMemoEntriesAsync(connection, transaction, definition.ModuleId, outcome.TableId, detailEntries, masterKeyValues, employeeName, token);
        }
    }

    /// <summary>先删同键旧值再写入：同一 (表, 字段, 行键) 只保留最近一次选择的来源。</summary>
    private static async Task ReplaceMemoEntriesAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        int moduleId,
        string table,
        IReadOnlyList<(string Field, string KeyValues, int Serial)> entries,
        string masterKeyValues,
        string employeeName,
        CancellationToken token)
    {
        if (entries.Count == 0)
        {
            return;
        }
        await FormChooserSourceMemo.DeleteEntriesAsync(connection, transaction, moduleId, table,
            entries.Select(entry => (entry.Field, entry.KeyValues)).ToList(), token);
        foreach (var (field, entryKeyValues, serial) in entries)
        {
            await FormChooserSourceMemo.InsertAsync(connection, transaction, moduleId, table, field, entryKeyValues, masterKeyValues, serial, employeeName, token);
        }
    }

    /// <summary>提交的来源必须确属该字段的启用来源，且该字段值得记忆（复合格主字段、多来源）。</summary>
    private static bool TryResolveRememberedSource(
        IReadOnlyList<FormFieldDefinition> fields,
        string fieldKey,
        int serial,
        out FormFieldDefinition? field)
    {
        field = fields.FirstOrDefault(item => item.Key.Equals(fieldKey, StringComparison.OrdinalIgnoreCase));
        if (field is null || !FormChooserSourceMemo.ShouldRemember(field))
        {
            field = null;
            return false;
        }
        if (!field.Choosers.Any(source => source.SerialNo == serial && source.Active && !string.IsNullOrWhiteSpace(source.Table)))
        {
            field = null;
            return false;
        }
        return true;
    }

    /// <summary>选择器同组展示字段回填（DisplayOnly CellRole=2 伴随主 CellRole=1）。</summary>
    internal static async Task ResolveChooserDisplaysAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        int moduleId,
        string masterTable,
        IReadOnlyList<FormFieldDefinition> fields,
        Dictionary<string, object?> row,
        IReadOnlyList<string> keyValues,
        CancellationToken token)
    {
        var companionsByGroup = GroupCompanions(fields);
        var mains = MainFieldsWithChoosers(fields, companionsByGroup);
        if (mains.Count == 0)
        {
            return;
        }
        // 来源按「这张单当初选的是哪个来源」解析；无记忆时回退首个启用来源。
        var rowKey = FormChooserSourceMemo.SerializeKey(keyValues);
        var memory = await FormChooserSourceMemo.ReadAsync(connection, transaction, moduleId, masterTable, rowKey, token);
        foreach (var main in mains)
        {
            if (!row.TryGetValue(main.Key, out var raw) || raw is null || string.IsNullOrWhiteSpace(raw.ToString()))
            {
                continue;
            }
            var remembered = memory.TryGetValue(FormChooserSourceMemo.EntryKey(main.Key, rowKey), out var serial) ? serial : (int?)null;
            var source = FormChooserSourceMemo.SelectSource(main, remembered);
            if (source is null)
            {
                continue;
            }
            await ResolveChooserGroupAsync(connection, transaction, main, source, companionsByGroup[main.CellGroup!], row, raw.ToString()!, token);
        }
    }

    /// <summary>
    /// 明细行的同组展示字段回填：与主表同一口径，按「明细行主键」定位记忆。
    /// 行键取自明细表主键列（含主表键与行号列），行增删后记忆自然失效，不会串到别行。
    /// </summary>
    internal static async Task ResolveDetailChooserDisplaysAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        int moduleId,
        string detailTable,
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyList<Dictionary<string, object?>> rows,
        IReadOnlyList<string> keyValues,
        CancellationToken token)
    {
        if (rows.Count == 0)
        {
            return;
        }
        var companionsByGroup = GroupCompanions(fields);
        var mains = MainFieldsWithChoosers(fields, companionsByGroup);
        if (mains.Count == 0)
        {
            return;
        }
        var detailPkColumns = await WorkbenchSql.GetPrimaryKeyColumnsAsync(connection, transaction, detailTable, token);
        if (detailPkColumns.Count == 0)
        {
            return;
        }
        var masterKey = FormChooserSourceMemo.SerializeKey(keyValues);
        var memory = await FormChooserSourceMemo.ReadAsync(connection, transaction, moduleId, detailTable, masterKey, token);
        foreach (var row in rows)
        {
            var rowKey = FormChooserSourceMemo.SerializeKey(detailPkColumns.Select(column => ValueToString(row.GetValueOrDefault(column))));
            foreach (var main in mains)
            {
                if (!row.TryGetValue(main.Key, out var raw) || raw is null || string.IsNullOrWhiteSpace(raw.ToString()))
                {
                    continue;
                }
                var remembered = memory.TryGetValue(FormChooserSourceMemo.EntryKey(main.Key, rowKey), out var serial) ? serial : (int?)null;
                var source = FormChooserSourceMemo.SelectSource(main, remembered);
                if (source is null)
                {
                    continue;
                }
                await ResolveChooserGroupAsync(connection, transaction, main, source, companionsByGroup[main.CellGroup!], row, raw.ToString()!, token);
            }
        }
    }

    /// <summary>
    /// 复合格从字段（同组展示列）：只认版式给出的 CellRole/CellGroup。
    ///
    /// 这里不再要求 DisplayOnly：该标记源自字段级的 FORM_CELL_ROLE（那一列已退役、读取时恒为 0），
    /// 而版式的 CellRole 是在它之后才施加的，卡 DisplayOnly 会让所有从字段都进不来，
    /// 于是"选择器回写出来的名称列"在重新打开单据时永远回填不上。
    /// </summary>
    private static Dictionary<string, List<FormFieldDefinition>> GroupCompanions(IReadOnlyList<FormFieldDefinition> fields) =>
        fields
            .Where(field => field.CellRole == 2 && !string.IsNullOrWhiteSpace(field.CellGroup))
            .GroupBy(field => field.CellGroup!, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(group => group.Key, group => group.ToList(), StringComparer.OrdinalIgnoreCase);

    /// <summary>有同组展示从字段、且存在可用来源的复合格主字段（无可用来源时无需解析）。</summary>
    private static List<FormFieldDefinition> MainFieldsWithChoosers(
        IReadOnlyList<FormFieldDefinition> fields,
        Dictionary<string, List<FormFieldDefinition>> companionsByGroup) =>
        fields
            .Where(field => field.CellRole == 1
                && !string.IsNullOrWhiteSpace(field.CellGroup)
                && companionsByGroup.ContainsKey(field.CellGroup!)
                && FormChooserSourceMemo.SelectSource(field, null) is not null)
            .ToList();

    private static async Task ResolveChooserGroupAsync(
        SqlConnection connection,
        SqlTransaction? transaction,
        FormFieldDefinition main,
        FieldChooserSource source,
        IReadOnlyList<FormFieldDefinition> companions,
        Dictionary<string, object?> row,
        string value,
        CancellationToken token)
    {
        var table = source.Table!.Trim();
        if (!WorkbenchSql.Identifier.IsMatch(table) || !await WorkbenchSql.TableExistsAsync(connection, table, token, transaction))
        {
            return;
        }

        // Return mapping consumed as ordered RETURN_ITEMS JSON
        var mapping = ChooserReturnItems.Parse(source.ReturnMapping) ?? [];
        var keyColumn = mapping.FirstOrDefault(pair => string.Equals(FormFieldSelector.NormalizeChooserTarget(pair.Target), main.Key, StringComparison.OrdinalIgnoreCase))?.Column;
        if (string.IsNullOrWhiteSpace(keyColumn))
        {
            keyColumn = main.Key;
        }
        if (!WorkbenchSql.Identifier.IsMatch(keyColumn))
        {
            return;
        }

        var selected = new List<(FormFieldDefinition Field, string Column)>();
        foreach (var companion in companions)
        {
            var column = mapping.FirstOrDefault(pair => string.Equals(FormFieldSelector.NormalizeChooserTarget(pair.Target), companion.Key, StringComparison.OrdinalIgnoreCase))?.Column;
            if (string.IsNullOrWhiteSpace(column))
            {
                column = companion.Key;
            }
            if (!WorkbenchSql.Identifier.IsMatch(column))
            {
                return;
            }
            selected.Add((companion, column));
        }

        var columns = selected.Select(item => item.Column).Append(keyColumn).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (!await WorkbenchSql.ColumnsExistAsync(connection, table, columns, token, transaction))
        {
            return;
        }

        var select = string.Join(",", columns.Select(column => $"[{column}]"));
        await using var command = new SqlCommand($"SELECT TOP 1 {select} FROM dbo.[{table}] WHERE [{keyColumn}]=@Value;", connection, transaction);
        command.Parameters.Add("@Value", SqlDbType.NVarChar, 256).Value = value;
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token))
        {
            return;
        }
        foreach (var (field, column) in selected)
        {
            row[field.Key] = reader.IsDBNull(reader.GetOrdinal(column)) ? null : reader.GetValue(reader.GetOrdinal(column));
        }
    }

    private static string? NormalizeIdempotencyKey(string? key)
    {
        var normalized = key?.Trim();
        return string.IsNullOrWhiteSpace(normalized) || normalized.Length > 128 ? null : normalized;
    }

    /// <summary>从唯一键冲突异常消息解析索引名（英文与中文两种消息句式）。解析失败时返回 false。</summary>
    private static bool TryParseDuplicateIndexName(string message, out string indexName)
    {
        // 英文：Cannot insert duplicate key row in object 'dbo.X' with unique index 'IX_NAME'.
        //        Violation of PRIMARY KEY constraint 'PK_X'. Cannot insert duplicate key in object 'dbo.X'.
        // 中文：违反了 PRIMARY KEY 约束“PK_X”。不能在对象“dbo.X”中插入重复键。
        //        违反了 UNIQUE KEY 约束“UQ_X”。不能在对象“dbo.X”中插入重复键。
        // 2627（主键冲突）与 2601（唯一索引冲突）消息结构一致。两种句式都要认：
        // 只认英文时，中文实例上解析必然失败，"单号冲突"那条分支会静默退化成上抛。
        var match = System.Text.RegularExpressions.Regex.Match(
            message,
            @"(?:with\s+(?:unique\s+index|PRIMARY\s+KEY)|(?:PRIMARY|UNIQUE)\s+KEY\s*约束)\s*['\u201C\u201D](?<name>[^'\u201C\u201D]+)['\u201C\u201D]",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase, TimeSpan.FromSeconds(1));
        indexName = match.Success ? match.Groups["name"].Value : string.Empty;
        return match.Success;
    }

    /// <summary>冲突索引的列清单与是否为主键。</summary>
    internal sealed record ConflictIndex(IReadOnlyList<string> Columns, bool IsPrimaryKey);

    /// <summary>冲突索引覆盖到了该列，或冲突索引就是主键且覆盖到某个主键列。</summary>
    internal static bool IndexCoversBillNo(ConflictIndex conflict, IReadOnlyList<string> pkColumns, string billNoField) =>
        conflict.Columns.Any(column => column.Equals(billNoField, StringComparison.OrdinalIgnoreCase))
        || (conflict.IsPrimaryKey && pkColumns.Any(pk => conflict.Columns.Contains(pk, StringComparer.OrdinalIgnoreCase)));

    /// <summary>
    /// 读出冲突索引的列：判定"撞的是哪一列"用，从而决定把字段错误挂到哪个主键上。
    /// </summary>
    private static async Task<ConflictIndex> ReadConflictIndexColumnsAsync(
        SqlConnection connection,
        SqlTransaction transaction,
        string table,
        string indexName,
        CancellationToken token)
    {
        const string sql = """
            SELECT c.name AS COLUMN_NAME,i.is_primary_key AS IS_PK
            FROM sys.indexes i
            JOIN sys.index_columns ic ON i.object_id=ic.object_id AND i.index_id=ic.index_id
            JOIN sys.columns c ON ic.object_id=c.object_id AND ic.column_id=c.column_id
            WHERE i.name=@IndexName AND i.object_id=OBJECT_ID(N'dbo.' + @Table);
            """;
        await using var command = new SqlCommand(sql, connection, transaction);
        command.Parameters.Add("@IndexName", SqlDbType.NVarChar, 256).Value = indexName;
        command.Parameters.Add("@Table", SqlDbType.NVarChar, 256).Value = table;
        var columns = new List<string>();
        var isPrimaryKey = false;
        await using var reader = await command.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            columns.Add(reader.GetString(reader.GetOrdinal("COLUMN_NAME")));
            isPrimaryKey |= reader.GetBoolean(reader.GetOrdinal("IS_PK"));
        }
        return new ConflictIndex(columns, isPrimaryKey);
    }

    private static string SerializeResultKey(IReadOnlyList<string> keyValues) => JsonSerializer.Serialize(keyValues);

    private static IReadOnlyList<string> ParseResultKey(string json)
    {
        try
        {
            return JsonSerializer.Deserialize<string[]>(json) ?? [];
        }
        catch
        {
            return json.Split(',', StringSplitOptions.RemoveEmptyEntries);
        }
    }

    private static string ValueToString(object? value) => WorkbenchSql.ValueToString(value);

    /// <summary>判断状态位列是否为真：兼容 bit 列返回的 bool，以及历史遗留的 1/0 数值或字符串。</summary>
    private static bool IsStatusTrue(IReadOnlyDictionary<string, object?> row, string column)
    {
        if (!row.TryGetValue(column, out var value) || value is null) return false;
        return value switch
        {
            bool b => b,
            string s => s.Trim() == "1" || s.Trim().Equals("true", StringComparison.OrdinalIgnoreCase),
            int i => i != 0,
            long l => l != 0,
            byte b2 => b2 != 0,
            short s2 => s2 != 0,
            decimal d => d != 0,
            _ => false,
        };
    }

    private static bool ValuesEqual(object? left, object? right) => WorkbenchSql.ValuesEqual(left, right);

    private SqlConnection CreateConnection() => connections.Create();
}

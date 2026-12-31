using System.Collections.Concurrent;
using System.Globalization;
using System.Text.RegularExpressions;

using EOS.API.Models;

namespace EOS.API.Data;

/// <summary>
/// 记录保存载荷的纯校验/转换逻辑（与数据库解耦，便于单元测试）。
/// 规则：
/// - 只接受表单定义内的字段；未知字段、只读/虚拟/serverFilled 字段一律拒绝（审计列视为服务端持有）；
/// - 按 F_TYPE 做类型转换；必填（IS_VERIFY）非空；REGEX 校验；
/// - 默认值（DFT_VALUE）在新增时服务端应用（不信任前端）。
/// </summary>
internal static class RecordPayloadValidator
{
    public static readonly IReadOnlySet<string> AuditColumns = new HashSet<string>(
        WorkflowStates.LifecycleActorColumns,
        StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// 长度校验只适用于字符类型。datetime/numeric 等类型的 sys.columns.max_length 是字节数
    /// （如 datetime=8、numeric(18,2)=9），不能当作字符上限，否则 ISO 日期/较长数值会被误拒。
    /// </summary>
    private static bool IsTextType(string dataType) => FieldTypeCatalog.IsText(dataType);

    private static string EffectivePhysicalType(FormFieldDefinition field) =>
        string.IsNullOrWhiteSpace(field.PhysicalDataType)
            ? string.Empty
            : field.PhysicalDataType.Trim().ToLowerInvariant();

    public static bool IsAuditColumn(string field) => AuditColumns.Contains(field);

    /// <summary>
    /// 主键（主档编号/单据号）被改动的错误码与文案。主键是记录对外的身份：单据、库存账、批次账、
    /// 报表条件都按它的**值**引用，改它等于把那些引用改断。
    /// </summary>
    public const string ImmutableKeyCode = "PRIMARY_KEY_IMMUTABLE";

    public const string ImmutableKeyMessage = "主档编号是记录的身份，建立后不可修改。";

    /// <summary>
    /// 主键不可改的独立闸门（修改路径专用）：提交值与记录键**同值**视为"原样回传"（忽略），
    /// 不同值一律拒绝。
    ///
    /// <para>
    /// 为什么不靠只读位：本类对"只读且必填"的字段是**放行**的——那是给只读联动列留的口子
    /// （如由币别带出的汇率），主键会被顺带放过去；而写入侧"跳过主键列"的写法又会让改动
    /// 静默丢弃，调用方以为改成功了。编辑态只读只是界面体验，服务端必须自己说清这件事。
    /// </para>
    /// </summary>
    public static IReadOnlyList<FieldError> CheckImmutableKeys(
        IReadOnlyList<string> pkColumns,
        IReadOnlyList<string> keyValues,
        IReadOnlyDictionary<string, object?> submitted)
    {
        List<FieldError>? errors = null;
        for (var index = 0; index < pkColumns.Count && index < keyValues.Count; index++)
        {
            if (!submitted.TryGetValue(pkColumns[index], out var value) || value is null)
            {
                continue;
            }
            if (IsSameKey(value, keyValues[index]))
            {
                continue;
            }
            (errors ??= []).Add(new FieldError(pkColumns[index], ImmutableKeyMessage, ImmutableKeyCode));
        }
        return errors ?? (IReadOnlyList<FieldError>)[];
    }

    /// <summary>
    /// "还是同一个键"的判据：值相等（含数值主键的跨类型比较），或只差大小写/首尾空白。
    /// 与库内 CI 排序规则一致——记录本来就是按 URL 里的键查出来的，大小写不同不是"改了编号"。
    /// </summary>
    private static bool IsSameKey(object? submitted, string keyValue) =>
        WorkbenchSql.ValuesEqual(submitted, keyValue)
        || (submitted is string text
            && string.Equals(text.Trim(), keyValue.Trim(), StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// decimal/numeric 超精度校验：precision/scale 源自 sys.types 随 form-definition 下发。
    /// 仅 decimal/numeric 启用——float 无精度语义、money 固定 scale=4，均不适用。
    /// 校验为拒绝式（不做静默舍入），与服务端 decimal away-from-zero 语义一致。
    /// </summary>
    private static FieldError? CheckNumericScale(
        FormFieldDefinition field, object? value, int? amountDecimals, int? quantityDecimals)
    {
        if (value is not decimal number || field.Precision is not int precision || field.Scale is not int scale)
        {
            return null;
        }
        // 抽象类型决定“是不是数值字段”，物理类型决定“有没有精度语义”（float/real 无精度）。
        if (!FieldTypeCatalog.IsNumeric(field.DataType))
        {
            return null;
        }
        if (FieldTypeCatalog.IsPhysicalFloat(EffectivePhysicalType(field)))
        {
            return null;
        }
        // 业务精度优先于存储精度（ADR-037）：存储是 decimal(18,4) 能放 4 位，但日元只该收 0 位；
        // 数量按单位精度（"个" 0 位、千克 3 位）。单价/汇率不在此列——它们的精度必须高于金额。
        if (amountDecimals is int amountScale && IsAmountField(field))
        {
            scale = amountScale;
        }
        else if (quantityDecimals is int quantityScale && IsQuantityField(field))
        {
            scale = quantityScale;
        }
        // scale 有两个来源，两处都可能越界：列的 sys.columns.scale（T-SQL 允许 decimal(38,38)），
        // 业务精度（CURR.DECIMAL_PLACES / 单位精度，tinyint 可达 255）。
        // 而 decimal.Round 的 decimals 只接受 0–28，越界会抛 ArgumentOutOfRangeException——
        // 那是**校验器自己炸掉**（对外表现为 400 带 .NET 异常文案），不是用户输入的问题。
        // 只在"用于舍入"处夹取：整数位仍按**声明值**算，否则 decimal(38,38) 被夹成 28 位后
        // 会凭空多出 10 位整数位，把"整数部分只有 0 位"的列误判成能放 10 位数。
        var roundScale = Math.Clamp(scale, 0, 28);
        var rounded = decimal.Round(number, roundScale, MidpointRounding.AwayFromZero);
        if (rounded != number)
        {
            return new FieldError(field.Key, $"小数位超出精度（最多 {roundScale} 位）。", "SCALE_EXCEEDED");
        }
        // 整数位同理：precision - scale 可能大于 28，Math.Pow(10, n) 强转 decimal 会溢出。
        // 取到 decimal 上限即等同于"无整数位约束"（decimal 本身也超不过它）。
        var integerDigits = Math.Max(0, precision - scale);
        var integerLimit = integerDigits >= 28 ? decimal.MaxValue : (decimal)Math.Pow(10, integerDigits);
        if (integerLimit != decimal.MaxValue && Math.Abs(number) >= integerLimit)
        {
            return new FieldError(field.Key, $"数值超出精度范围（整数部分最多 {integerDigits} 位）。", "PRECISION_EXCEEDED");
        }
        return null;
    }

    public sealed record ValidationResult(
        IReadOnlyList<FieldError> Errors,
        IReadOnlyDictionary<string, object?> Converted);

    /// <summary>
    /// 金额类字段：优先看语义登记（ADR-038），未登记时回退列名。
    /// 金额的小数位跟货币走，而不是跟存储的 scale 走。
    /// </summary>
    private static string RequiredMessage(FormFieldDefinition field) =>
        string.IsNullOrWhiteSpace(field.VerifyMessage) ? "该字段不能为空。" : field.VerifyMessage.Trim();

    private static string RegexFailureMessage(FormFieldDefinition field) =>
        string.IsNullOrWhiteSpace(field.RegexMessage) ? "内容不符合格式要求。" : field.RegexMessage.Trim();

    private static bool IsNumericRangeType(string type) => FieldTypeCatalog.IsNumeric(type);

    private static bool IsDateRangeType(string type)
        => FieldTypeCatalog.Normalize(type) is FieldTypeCatalog.Date or FieldTypeCatalog.DateTimeType;

    /// <summary>
    /// 录入期区间（FIELDS.MIN_VALUE / MAX_VALUE）：边界按不变文化解析，解析不了按"未配置"容错——
    /// 写坏的边界由字段保存时拦下，运行期不因一条脏配置卡死整张单据；提示语引用配置原文。
    /// </summary>
    private static FieldError? CheckFieldRange(FormFieldDefinition field, object? value)
    {
        if (value is null) return null;
        var hasMin = !string.IsNullOrWhiteSpace(field.MinValue);
        var hasMax = !string.IsNullOrWhiteSpace(field.MaxValue);
        if (!hasMin && !hasMax) return null;
        var type = field.DataType.Trim().ToLowerInvariant();
        if (IsNumericRangeType(type))
        {
            var numericText = Convert.ToString(value, CultureInfo.InvariantCulture);
            if (string.IsNullOrWhiteSpace(numericText)) return null;
            if (type.Contains("float", StringComparison.Ordinal) || type.Contains("real", StringComparison.Ordinal)
                || FieldTypeCatalog.IsPhysicalFloat(EffectivePhysicalType(field)))
            {
                if (!double.TryParse(numericText, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)) return null;
                if (hasMin && double.TryParse(field.MinValue!.Trim(), NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var lower)
                    && number < lower)
                    return new FieldError(field.Key, $"不得小于 {field.MinValue!.Trim()}。", "RANGE_VIOLATION");
                if (hasMax && double.TryParse(field.MaxValue!.Trim(), NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var upper)
                    && number > upper)
                    return new FieldError(field.Key, $"不得大于 {field.MaxValue!.Trim()}。", "RANGE_VIOLATION");
            }
            else
            {
                if (!decimal.TryParse(numericText, NumberStyles.Number, CultureInfo.InvariantCulture, out var number)) return null;
                if (hasMin && decimal.TryParse(field.MinValue!.Trim(), NumberStyles.Number, CultureInfo.InvariantCulture, out var lower)
                    && number < lower)
                    return new FieldError(field.Key, $"不得小于 {field.MinValue!.Trim()}。", "RANGE_VIOLATION");
                if (hasMax && decimal.TryParse(field.MaxValue!.Trim(), NumberStyles.Number, CultureInfo.InvariantCulture, out var upper)
                    && number > upper)
                    return new FieldError(field.Key, $"不得大于 {field.MaxValue!.Trim()}。", "RANGE_VIOLATION");
            }
            return null;
        }
        if (value is DateTime moment && IsDateRangeType(type))
        {
            if (hasMin && DateTime.TryParse(field.MinValue!.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var lower)
                && moment < lower)
                return new FieldError(field.Key, $"不得早于 {field.MinValue!.Trim()}。", "RANGE_VIOLATION");
            if (hasMax && DateTime.TryParse(field.MaxValue!.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var upper)
                && moment > upper)
                return new FieldError(field.Key, $"不得晚于 {field.MaxValue!.Trim()}。", "RANGE_VIOLATION");
        }
        return null;
    }

    private static bool IsAmountField(FormFieldDefinition field)
        => FieldTypeCatalog.Resolve(field.DataType, field.NumericRole) == FieldTypeCatalog.Amount
        || string.Equals(field.NumericRole, "AMOUNT", StringComparison.OrdinalIgnoreCase)
        || (FieldTypeCatalog.Normalize(field.DataType) == FieldTypeCatalog.Decimal
            && (field.Key.Contains("AMOUNT", StringComparison.OrdinalIgnoreCase)
                || field.Key.EndsWith("_SUM", StringComparison.OrdinalIgnoreCase)));

    /// <summary>数量类字段：只看类型/语义登记，不回退列名——数量列名太杂，猜错会把单价当成数量。</summary>
    private static bool IsQuantityField(FormFieldDefinition field) =>
        FieldTypeCatalog.Resolve(field.DataType, field.NumericRole) == FieldTypeCatalog.Qty
        || string.Equals(field.NumericRole, "QTY", StringComparison.OrdinalIgnoreCase);

    public static ValidationResult ValidateSubmitted(
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyDictionary<string, string?> values,
        int? amountDecimals = null,
        int? quantityDecimals = null)
    {
        var map = fields.ToDictionary(field => field.Key, StringComparer.OrdinalIgnoreCase);
        var errors = new List<FieldError>();
        var converted = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, raw) in values)
        {
            if (!map.TryGetValue(key, out var field))
            {
                errors.Add(new FieldError(key, "字段不在表单定义中。", "UNKNOWN_FIELD"));
                continue;
            }
            // 服务端持有（serverFilled）与虚拟字段拒绝客户端提交。
            if (field.IsVirtual || field.ServerFilled || field.DisplayOnly)
            {
                errors.Add(new FieldError(key, "该字段由服务端维护，不可提交。", "READONLY_FIELD"));
                continue;
            }
            // 只读字段只在「界面确实会带值」时才算可写：必填的联动字段，或带选择器的回填字段
            // ——与前端 writableFields 同一口径。否则界面上根本打不开的格子仍可被构造请求改写；
            // 模块判别字段（模块 FILTER 依赖它，如按保密/离职标志分表的工资表）尤其不能被改，
            // 改后记录会落到另一个模块的可见范围。
            // 无选择器的只读联动列（如由币别带出的汇率）不靠提交：服务端在保存主表前补齐
            // （MasterDerivedColumnFiller），两者不冲突。
            if (field.IsReadonly
                && !field.IsRequired
                && !field.Choosers.Any(source => source.Active && !string.IsNullOrWhiteSpace(source.Table)))
            {
                errors.Add(new FieldError(key, "该字段为只读，不可提交。", "READONLY_FIELD"));
                continue;
            }
            // Trim whitespace before validation and storage
            var trimmed = raw?.Trim();
            if (trimmed is not null && IsTextType(field.DataType) && field.MaxLength is int maxLength && trimmed.Length > maxLength)
            {
                errors.Add(new FieldError(key, $"内容长度超出限制（最多 {maxLength} 字符）。", "VALUE_TOO_LONG"));
                continue;
            }
            if (!string.IsNullOrWhiteSpace(trimmed) && field.Options is { Count: > 0 } options
                && !options.Any(option => string.Equals(option.Value, trimmed, StringComparison.Ordinal)))
            {
                errors.Add(new FieldError(key, "内容不在下拉选项范围内。", "INVALID_OPTION"));
                continue;
            }
            if (!TryConvert(field, trimmed, out var value))
            {
                errors.Add(new FieldError(key, "数值格式不正确。", "INVALID_VALUE"));
                continue;
            }
            var scaleError = CheckNumericScale(field, value, amountDecimals, quantityDecimals);
            if (scaleError is not null)
            {
                errors.Add(scaleError);
                continue;
            }
            var rangeError = CheckFieldRange(field, value);
            if (rangeError is not null)
            {
                errors.Add(rangeError);
                continue;
            }
            converted[key] = value;
        }
        return new ValidationResult(errors, converted);
    }

    /// <summary>
    /// 元数据默认值里的日期哨兵：<c>DFT_VALUE='D'</c> 表示"今天"，只对日期/时间类型字段生效。
    ///
    /// <para>
    /// 新增态（下发默认值给客户端）与保存态（缺省时补齐默认值）必须用**同一判据**。
    /// 客户端只会把默认值原样套进表单，它不认识哨兵；若只有保存侧认识，下发下去的哨兵
    /// 就会被当作普通值提交，保存时因无法转换为日期而被拒（表现为"什么也没动，一点保存就报格式错"）。
    /// </para>
    /// </summary>
    public static bool IsTodayDefault(string dataType, string? defaultValue)
        => !string.IsNullOrWhiteSpace(defaultValue)
           && defaultValue.Trim().Equals("D", StringComparison.OrdinalIgnoreCase)
           && FieldTypeCatalog.Normalize(dataType) is FieldTypeCatalog.Date or FieldTypeCatalog.DateTimeType;

    public static void ApplyDefaults(IReadOnlyList<FormFieldDefinition> fields, IDictionary<string, object?> values)
    {
        foreach (var field in fields)
        {
            if (field.IsReadonly || field.IsVirtual || field.ServerFilled || field.DisplayOnly || values.ContainsKey(field.Key)) continue;
            if (string.IsNullOrWhiteSpace(field.DefaultValue)) continue;
            if (IsTodayDefault(field.DataType, field.DefaultValue))
            {
                values[field.Key] = DateTime.Today;
                continue;
            }
            if (TryConvert(field, field.DefaultValue, out var value)) values[field.Key] = value;
        }
    }

    /// <summary>
    /// 字段正则来自元数据（管理员可配置），必须带 match timeout：无超时的回溯失控模式会把整个
    /// 保存请求拖住。编译结果按模式文本缓存，避免每次保存重复解析同一条模式。
    /// </summary>
    private static readonly ConcurrentDictionary<string, Regex> FieldRegexes =
        new(StringComparer.Ordinal);

    /// <summary>
    /// 取字段正则的编译结果；无法编译的模式（历史元数据）返回 null。保存侧不因一条坏配置
    /// 让整个模块写不进——语法在字段维护侧拦（<see cref="FieldAdminRepository"/> 的保存校验）。
    /// </summary>
    private static Regex? TryCompileFieldRegex(string pattern)
    {
        if (FieldRegexes.TryGetValue(pattern, out var cached)) return cached;
        // 模式数受字段元数据规模约束（数百条）；超出即视为异常输入，整体重建
        if (FieldRegexes.Count > 1024) FieldRegexes.Clear();
        try
        {
            var compiled = new Regex(pattern, RegexOptions.None, TimeSpan.FromSeconds(1));
            FieldRegexes[pattern] = compiled;
            return compiled;
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    /// <summary>
    /// 字段值是否符合正则。匹配超时（回溯失控）按"不匹配"处理：宁可拒绝这一次输入，
    /// 也不让请求挂住。超时与不匹配共用 REGEX_MISMATCH，前端提示口径一致。
    /// </summary>
    private static bool MatchesFieldRegex(string textValue, string pattern)
    {
        if (TryCompileFieldRegex(pattern) is not { } regex) return true;
        try
        {
            return regex.IsMatch(textValue);
        }
        catch (RegexMatchTimeoutException)
        {
            return false;
        }
    }

    public static IReadOnlyList<FieldError> CheckRequiredAndRegex(
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyDictionary<string, object?> values)
    {
        var errors = new List<FieldError>();
        foreach (var field in fields)
        {
            if (field.IsVirtual || field.ServerFilled) continue;
            var present = values.TryGetValue(field.Key, out var value);
            // 勾选/布尔字段永远有值（true/false），不适用"必填"语义
            var isBoolean = FieldTypeCatalog.IsBoolean(field.DataType);
            if (field.IsRequired && !isBoolean)
            {
                if (!present || value is null || value is string text && string.IsNullOrWhiteSpace(text))
                {
                    errors.Add(new FieldError(field.Key, RequiredMessage(field), "REQUIRED_FIELD_MISSING"));
                    continue;
                }
            }
            if (string.IsNullOrWhiteSpace(field.Regex) || !present || value is null) continue;
            var textValue = Convert.ToString(value, CultureInfo.InvariantCulture) ?? string.Empty;
            if (!MatchesFieldRegex(textValue, field.Regex))
                errors.Add(new FieldError(field.Key, RegexFailureMessage(field), "REGEX_MISMATCH"));
        }
        return errors;
    }

    /// <summary>
    /// 明细行序号：**既有行保留原号，新行取下一个未占用号**。
    ///
    /// 序号（SERIAL_NO）是明细行的身份而不是序号：下游单据按"单号 + 项次"引用明细行，
    /// 若每次保存都按提交顺序重赋 1..n，删掉中间一行就会让其后各行整体前移，
    /// 下游引用便静默指向另一行。因此调用方把各行原有的项次随请求回传（未回传=新行），
    /// 这里接纳既有号、再给新行分配下一个未占用的号——行序变化不再改变其它行的身份。
    /// </summary>
    public static void AssignSerialNumbers(
        IReadOnlyList<IDictionary<string, object?>> rows,
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyList<string?>? submittedSerials = null)
    {
        var serialField = fields.FirstOrDefault(field => field.Key.Equals("SERIAL_NO", StringComparison.OrdinalIgnoreCase));
        if (serialField is null) return;
        var used = new HashSet<int>();
        var assigned = new bool[rows.Count];
        for (var index = 0; index < rows.Count; index++)
        {
            if (rows[index].ContainsKey(serialField.Key))
            {
                // 行内已有值（服务端带入或界面显式提交）：视为已占用，避免新行撞号
                if (int.TryParse(Convert.ToString(rows[index][serialField.Key], CultureInfo.InvariantCulture), out var existing)
                    && existing > 0)
                {
                    used.Add(existing);
                }
                assigned[index] = true;
                continue;
            }
            if (submittedSerials is null || index >= submittedSerials.Count) continue;
            if (!int.TryParse(submittedSerials[index]?.Trim(), out var remembered) || remembered <= 0) continue;
            if (!used.Add(remembered)) continue;
            if (TryConvert(serialField, remembered.ToString(CultureInfo.InvariantCulture), out var value))
            {
                rows[index][serialField.Key] = value;
                assigned[index] = true;
            }
        }
        // 新行取「已用最大号 +1」，**不复用空洞**：被删行留下的项次可能仍被下游单据引用，
        // 复用那个号会让新行顶替它的身份。号只会向上增长，历史引用的去向保持稳定。
        var next = used.Count == 0 ? 1 : used.Max() + 1;
        for (var index = 0; index < rows.Count; index++)
        {
            if (assigned[index]) continue;
            if (TryConvert(serialField, next.ToString(CultureInfo.InvariantCulture), out var value))
                rows[index][serialField.Key] = value;
            used.Add(next);
            next++;
        }
    }

    /// <summary>
    /// 数值输入规范化：全角数字/句点转半角、去除千分位逗号。
    /// 仅用于数值类型分支；日期与文本不受影响（文本 trim 由 ValidateSubmitted 处理）。
    /// </summary>
    private static string NormalizeNumericText(string text)
    {
        var builder = new System.Text.StringBuilder(text.Length);
        foreach (var character in text)
        {
            if (character >= '０' && character <= '９') builder.Append((char)(character - '０' + '0'));
            else if (character == '．') builder.Append('.');
            else builder.Append(character);
        }
        return builder.ToString().Replace(",", string.Empty);
    }

    /// <summary>
    /// 按字段的物理类型转换值（ADR-049：值转换一律按物理类型）；物理类型缺失时
    /// 按抽象类型走等价转换规则（虚拟字段 / 旧测试夹具）。
    /// </summary>
    public static bool TryConvert(FormFieldDefinition field, string? raw, out object? value)
    {
        value = null;
        if (string.IsNullOrWhiteSpace(raw)) return true;
        var physical = field.PhysicalDataType?.Trim();
        if (!string.IsNullOrWhiteSpace(physical))
            return TryConvertPhysical(physical, raw, out value);
        return TryConvert(field.DataType, raw, out value);
    }

    private static bool TryConvertPhysical(string physicalType, string raw, out object? value)
    {
        value = null;
        var type = physicalType.Trim().ToLowerInvariant();
        try
        {
            var text = raw.Trim();
            if (type == "bit")
            {
                value = text.Equals("true", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("1", StringComparison.Ordinal)
                    || text.Equals("是", StringComparison.Ordinal);
            }
            else if (type is "datetime" or "datetime2" or "smalldatetime" or "datetimeoffset"
                     or "date" or "time")
            {
                value = DateTime.Parse(text, CultureInfo.InvariantCulture);
            }
            else if (type == "bigint")
            {
                value = long.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
            }
            else if (type is "int" or "smallint" or "tinyint")
            {
                var parsed = long.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
                var (min, max) = type switch
                {
                    "tinyint" => (0L, 255L),
                    "smallint" => ((long)short.MinValue, (long)short.MaxValue),
                    _ => ((long)int.MinValue, (long)int.MaxValue),
                };
                if (parsed < min || parsed > max) return false;
                value = (int)parsed;
            }
            else if (type is "float" or "real")
            {
                value = double.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
            }
            else if (type is "decimal" or "numeric" or "money" or "smallmoney")
            {
                value = decimal.Parse(NormalizeNumericText(text), NumberStyles.Number, CultureInfo.InvariantCulture);
            }
            else if (type == "uniqueidentifier")
            {
                if (!System.Guid.TryParse(text, out _)) return false;
                value = text;
            }
            else
            {
                value = raw;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool TryConvertAbstract(string abstractType, string raw, out object? value)
    {
        value = null;
        var type = FieldTypeCatalog.Normalize(abstractType);
        try
        {
            var text = raw.Trim();
            switch (type)
            {
                case FieldTypeCatalog.Boolean:
                    value = text.Equals("true", StringComparison.OrdinalIgnoreCase)
                        || text.Equals("1", StringComparison.Ordinal)
                        || text.Equals("是", StringComparison.Ordinal);
                    return true;
                case FieldTypeCatalog.Date:
                case FieldTypeCatalog.DateTimeType:
                case FieldTypeCatalog.Time:
                    value = DateTime.Parse(text, CultureInfo.InvariantCulture);
                    return true;
                case FieldTypeCatalog.Integer:
                    var integer = long.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
                    value = integer is >= int.MinValue and <= int.MaxValue ? (int)integer : integer;
                    return true;
                case FieldTypeCatalog.Decimal:
                case FieldTypeCatalog.Amount:
                case FieldTypeCatalog.Price:
                case FieldTypeCatalog.Qty:
                case FieldTypeCatalog.Rate:
                case FieldTypeCatalog.Percent:
                    value = decimal.Parse(NormalizeNumericText(text), NumberStyles.Number, CultureInfo.InvariantCulture);
                    return true;
                case FieldTypeCatalog.Guid:
                    if (!System.Guid.TryParse(text, out _)) return false;
                    value = text;
                    return true;
                default:
                    value = raw;
                    return true;
            }
        }
        catch
        {
            return false;
        }
    }

    /// <summary>按类型名转换（兼容旧调用点与测试：抽象类型走统一规则，物理类型沿用历史分支）。</summary>
    public static bool TryConvert(string dataType, string? raw, out object? value)
    {
        value = null;
        if (string.IsNullOrWhiteSpace(raw))
        {
            value = null;
            return true;
        }
        if (FieldTypeCatalog.IsAbstract(dataType))
            return TryConvertAbstract(FieldTypeCatalog.Normalize(dataType), raw, out value);
        var type = dataType.ToLowerInvariant();
        try
        {
            var text = raw.Trim();
            if (type.Contains("bit", StringComparison.Ordinal))
            {
                value = text.Equals("true", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("1", StringComparison.Ordinal)
                    || text.Equals("是", StringComparison.Ordinal);
            }
            else if (type.Contains("datetime", StringComparison.Ordinal) || type.Contains("smalldatetime", StringComparison.Ordinal)
                     || type.Contains("date", StringComparison.Ordinal) || type.Contains("time", StringComparison.Ordinal))
            {
                value = DateTime.Parse(text, CultureInfo.InvariantCulture);
            }
            else if (type.Contains("bigint", StringComparison.Ordinal))
            {
                // bigint / smallint / tinyint 都含 "int"，但只有 bigint 的值域超出 int：
                // 不单列分支时，合法的 >2^31-1 会被当成"数值格式不正确"拒掉。
                value = long.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
            }
            else if (type.Contains("int", StringComparison.Ordinal))
            {
                value = int.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
            }
            else if (type.Contains("float", StringComparison.Ordinal) || type.Contains("real", StringComparison.Ordinal))
            {
                value = double.Parse(NormalizeNumericText(text), CultureInfo.InvariantCulture);
            }
            else if (type.Contains("decimal", StringComparison.Ordinal) || type.Contains("numeric", StringComparison.Ordinal)
                     || type.Contains("money", StringComparison.Ordinal))
            {
                value = decimal.Parse(NormalizeNumericText(text), NumberStyles.Number, CultureInfo.InvariantCulture);
            }
            else
            {
                value = raw;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }
}

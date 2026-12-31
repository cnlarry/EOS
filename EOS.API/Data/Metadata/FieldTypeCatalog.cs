using System.Globalization;

namespace EOS.API.Data;

/// <summary>
/// 字段抽象类型目录（ADR-049）：<c>FIELDS.F_TYPE</c> 只承载 14 个系统抽象类型，
/// 物理类型、长度、精度、小数位一律从 <c>sys.columns</c> 读取。
///
/// 这里同时保留对旧物理类型名（<c>nvarchar</c>/<c>decimal</c>/<c>int</c>…）与历史伪类型
/// （<c>String</c>/<c>Integer</c>）的归一映射：历史快照、测试夹具与过渡期数据仍会以物理名出现，
/// 归一后统一走抽象类型语义；新写入只允许 <see cref="All"/> 中的 14 个代码。
/// </summary>
public static class FieldTypeCatalog
{
    public const string Text = "TEXT";
    public const string LongText = "LONG_TEXT";
    public const string Integer = "INTEGER";
    public const string Decimal = "DECIMAL";
    public const string Amount = "AMOUNT";
    public const string Price = "PRICE";
    public const string Qty = "QTY";
    public const string Rate = "RATE";
    public const string Percent = "PERCENT";
    public const string Date = "DATE";
    public const string DateTimeType = "DATETIME";
    public const string Time = "TIME";
    public const string Boolean = "BOOLEAN";
    public const string Guid = "GUID";

    /// <summary>固定 14 个系统抽象类型（顺序即字段设置下拉顺序）。</summary>
    public static readonly IReadOnlyList<string> All =
    [
        Text, LongText, Integer, Decimal, Amount, Price, Qty, Rate, Percent,
        Date, DateTimeType, Time, Boolean, Guid,
    ];

    public static readonly IReadOnlySet<string> AllSet =
        new HashSet<string>(All, StringComparer.OrdinalIgnoreCase);

    /// <summary>五个数值语义族（类型本身承载 AMOUNT/PRICE/QTY/RATE/PERCENT 语义）。</summary>
    public static readonly IReadOnlySet<string> NumericFamilies =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { Amount, Price, Qty, Rate, Percent };

    private static readonly IReadOnlyDictionary<string, IReadOnlySet<string>> PhysicalAffinity =
        new Dictionary<string, IReadOnlySet<string>>(StringComparer.OrdinalIgnoreCase)
        {
            [Text] = Set("nvarchar", "varchar", "nchar", "char", "sysname", "text", "ntext"),
            [LongText] = Set("nvarchar", "varchar", "text", "ntext"),
            [Integer] = Set("int", "bigint", "smallint", "tinyint"),
            [Decimal] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Amount] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Price] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Qty] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Rate] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Percent] = Set("decimal", "numeric", "float", "real", "money", "smallmoney"),
            [Date] = Set("date"),
            [DateTimeType] = Set("datetime", "datetime2", "smalldatetime", "datetimeoffset"),
            [Time] = Set("time"),
            [Boolean] = Set("bit"),
            [Guid] = Set("uniqueidentifier"),
        };

    private static IReadOnlySet<string> Set(params string[] values) =>
        new HashSet<string>(values, StringComparer.OrdinalIgnoreCase);

    /// <summary>是否是可识别的类型名：14 个抽象代码或历史物理/伪类型名。</summary>
    public static bool IsKnownTypeName(string? type)
    {
        if (string.IsNullOrWhiteSpace(type)) return false;
        var lower = type.Trim().ToLowerInvariant();
        return lower is "text" or "long_text" or "integer" or "decimal" or "amount" or "price" or "qty"
            or "rate" or "percent" or "date" or "datetime" or "time" or "boolean" or "guid"
            or "nvarchar" or "varchar" or "nchar" or "char" or "sysname" or "ntext"
            or "int" or "bigint" or "smallint" or "tinyint"
            or "numeric" or "float" or "real" or "double" or "money" or "smallmoney"
            or "datetime2" or "smalldatetime" or "datetimeoffset" or "bit" or "uniqueidentifier"
            or "idcard" or "url" or "email" or "phoneno" or "zipcode" or "string"
            or "binary" or "varbinary" or "image" or "xml" or "timestamp" or "rowversion"
            or "sql_variant" or "geometry" or "geography" or "hierarchyid";
    }

    /// <summary>是否已是 14 个抽象类型代码（忽略大小写）。</summary>
    public static bool IsAbstract(string? type) => !string.IsNullOrWhiteSpace(type) && AllSet.Contains(type.Trim());

    /// <summary>
    /// 归一为抽象类型：抽象类型原样返回大写；旧物理类型/历史伪类型按映射表转换；
    /// 空值或未知类型回退 <see cref="Text"/>（与历史读取侧 <c>COALESCE(F_TYPE,'nvarchar')</c> 同口径）。
    /// </summary>
    public static string Normalize(string? type)
    {
        var raw = type?.Trim();
        if (string.IsNullOrEmpty(raw)) return Text;
        var lower = raw.ToLowerInvariant();
        return lower switch
        {
            "text" => Text,
            "long_text" => LongText,
            "integer" => Integer,
            "decimal" => Decimal,
            "amount" => Amount,
            "price" => Price,
            "qty" => Qty,
            "rate" => Rate,
            "percent" => Percent,
            "date" => Date,
            "datetime" => DateTimeType,
            "time" => Time,
            "boolean" => Boolean,
            "guid" => Guid,
            "nvarchar" or "varchar" or "nchar" or "char" or "sysname" => Text,
            "ntext" => LongText,
            "int" or "bigint" or "smallint" or "tinyint" => Integer,
            "numeric" or "float" or "real" or "double" or "money" or "smallmoney" => Decimal,
            "datetime2" or "smalldatetime" or "datetimeoffset" => DateTimeType,
            "bit" => Boolean,
            "uniqueidentifier" => Guid,
            "idcard" or "url" or "email" or "phoneno" or "zipcode" or "string" => Text,
            "binary" or "varbinary" or "image" or "xml" or "timestamp" or "rowversion"
                or "sql_variant" or "geometry" or "geography" or "hierarchyid" => Text,
            _ => Text,
        };
    }

    /// <summary>
    /// 结合旧语义标签解析最终类型：旧快照/旧元数据里 <c>dataType=decimal</c> 且带 <c>AMOUNT</c>
    /// 语义族时仍归到对应族；抽象类型本身已带语义，标签不再覆盖它。
    /// </summary>
    public static string Resolve(string? dataType, string? numericRole)
    {
        var normalized = Normalize(dataType);
        if (normalized == Decimal && !string.IsNullOrWhiteSpace(numericRole))
        {
            var role = numericRole.Trim().ToUpperInvariant();
            if (NumericFamilies.Contains(role)) return role;
        }
        return normalized;
    }

    public static bool IsNumeric(string? type) =>
        Normalize(type) is Integer or Decimal or Amount or Price or Qty or Rate or Percent;

    /// <summary>小数族（DECIMAL 与五个语义族）。</summary>
    public static bool IsDecimalFamily(string? type) =>
        Normalize(type) is Decimal or Amount or Price or Qty or Rate or Percent;

    public static bool IsInteger(string? type) => Normalize(type) == Integer;
    public static bool IsText(string? type) => Normalize(type) is Text or LongText;
    public static bool IsLongText(string? type) => Normalize(type) == LongText;
    public static bool IsBoolean(string? type) => Normalize(type) == Boolean;
    public static bool IsGuid(string? type) => Normalize(type) == Guid;
    public static bool IsDate(string? type) => Normalize(type) == Date;
    public static bool IsTime(string? type) => Normalize(type) == Time;

    /// <summary>日期/日期时间/时间（显示格式与日期控件族）。</summary>
    public static bool IsDateOrTime(string? type) => Normalize(type) is Date or DateTimeType or Time;

    /// <summary>列表关键字/选择器关键字检索的“日期类”字段判定。</summary>
    public static bool IsDateLike(string? type) => Normalize(type) is Date or DateTimeType or Time;

    /// <summary>列表关键字/选择器关键字检索的“文本类”字段判定（文本与日期/时间都按字符串匹配）。</summary>
    public static bool IsTextLike(string? type) => IsText(type) || IsDateLike(type);

    /// <summary>可设置数值/日期区间的类型：数值族与 DATE/DATETIME（TIME 只表示时刻）。</summary>
    public static bool IsRangeType(string? type) => Normalize(type) is Integer or Decimal or Amount or Price or Qty or Rate or Percent or Date or DateTimeType;

    /// <summary>正则仅文本/长文本/整数。</summary>
    public static bool AllowsRegex(string? type) => Normalize(type) is Text or LongText or Integer;

    /// <summary>下拉选项仅文本/长文本/整数。</summary>
    public static bool AllowsOptions(string? type) => Normalize(type) is Text or LongText or Integer;

    /// <summary>占位提示：布尔与 GUID 禁用。</summary>
    public static bool AllowsPlaceholder(string? type) => Normalize(type) is not (Boolean or Guid);

    /// <summary>自动增长仅整数。</summary>
    public static bool AllowsAutoIncrement(string? type) => Normalize(type) == Integer;

    /// <summary>物理类型是否属于抽象类型的亲和性集合；物理类型未知时放行。</summary>
    public static bool IsAffinityCompatible(string? abstractType, string? physicalType)
    {
        if (string.IsNullOrWhiteSpace(physicalType)) return true;
        var normalized = Normalize(abstractType);
        if (!PhysicalAffinity.TryGetValue(normalized, out var allowed)) return true;
        return allowed.Contains(physicalType.Trim());
    }

    public static bool IsPhysicalDecimalOrNumeric(string? physicalType) =>
        !string.IsNullOrWhiteSpace(physicalType)
        && physicalType.Trim().ToLowerInvariant() is "decimal" or "numeric";

    public static bool IsPhysicalFloat(string? physicalType) =>
        !string.IsNullOrWhiteSpace(physicalType)
        && physicalType.Trim().ToLowerInvariant() is "float" or "real";

    public static bool IsPhysicalMoney(string? physicalType) =>
        !string.IsNullOrWhiteSpace(physicalType)
        && physicalType.Trim().ToLowerInvariant() is "money" or "smallmoney";

    /// <summary>从类型推导兼容期 <c>NUMERIC_ROLE</c>：只有五个语义族有值，其余为 null。</summary>
    public static string? NumericRoleFor(string? type)
    {
        var normalized = Normalize(type);
        return NumericFamilies.Contains(normalized) ? normalized : null;
    }

    /// <summary>类型默认显示格式（无 DISPLAY_FORMAT 时）。PERCENT 用字面量百分号，不做 ×100。</summary>
    public static string DefaultDisplayFormat(string? type, int amountDecimals = 2)
    {
        var normalized = Resolve(type, null);
        return normalized switch
        {
            Integer => "0",
            Amount => amountDecimals <= 0 ? "#,##0" : "#,##0." + new string('0', Math.Min(amountDecimals, 6)),
            Price => "#,##0.####",
            Qty => "#,##0.####",
            Rate => "#,##0.######",
            Decimal => "#,##0.######",
            Percent => "#,##0.##'%'",
            _ => "",
        };
    }

    /// <summary>物理类型映射为抽象类型（登记物理表、生成字段元数据时使用）。</summary>
    public static string MapPhysical(string? physicalType) => Normalize(physicalType);

    /// <summary>兼容别名：与历史 <c>IsNumericType</c> 同名的类型判断。</summary>
    public static bool IsNumericType(string? dataType) => IsNumeric(dataType);

    /// <summary>物理列长度（字符数）换算：与 sys.columns 的 max_length 字节语义一致。</summary>
    public static string Describe(string? type) =>
        Normalize(type).ToString(CultureInfo.InvariantCulture);
}

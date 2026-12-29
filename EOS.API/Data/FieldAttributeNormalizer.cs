using System.Globalization;

namespace EOS.API.Data;

/// <summary>
/// 字段录入期属性（FIELDS.PLACEHOLDER / MIN_VALUE / MAX_VALUE / VERIFY_MESSAGE / REGEX_MESSAGE）的保存期规范化：
/// 文本类去首尾空白、空串归 null、限 200 字；区间边界只在数值/日期字段成立，按不变文化解析并统一成规范写法，
/// 非法边界直接拒绝保存。运行期遇到脏边界按"未配置"容错，不让一条坏配置卡死整张单据。
/// </summary>
internal static class FieldAttributeNormalizer
{
    private const int MaxTextLength = 200;

    /// <summary>与 RecordPayloadValidator.TryConvert / 前端 fieldVariant 的数值分支一致。</summary>
    internal static bool IsNumericType(string? dataType)
    {
        var type = (dataType ?? string.Empty).Trim().ToLowerInvariant();
        return type.Contains("int", StringComparison.Ordinal)
            || type.Contains("decimal", StringComparison.Ordinal)
            || type.Contains("numeric", StringComparison.Ordinal)
            || type.Contains("money", StringComparison.Ordinal)
            || type.Contains("float", StringComparison.Ordinal)
            || type.Contains("real", StringComparison.Ordinal);
    }

    /// <summary>日期区间只对日期/日期时间成立（time 只表示时刻，不接受日期区间）。</summary>
    internal static bool IsDateType(string? dataType)
    {
        var type = (dataType ?? string.Empty).Trim().ToLowerInvariant();
        return type is "date" or "datetime" or "datetime2" or "smalldatetime";
    }

    internal static (string? Value, string? Error) NormalizeText(string? raw, string label)
    {
        if (string.IsNullOrWhiteSpace(raw)) return (null, null);
        var text = raw.Trim();
        if (text.Length > MaxTextLength) return (null, $"{label}最多 {MaxTextLength} 字。");
        return (text, null);
    }

    internal static (string? MinValue, string? MaxValue, string? Error) NormalizeBounds(
        string? rawMin, string? rawMax, string? dataType)
    {
        var min = string.IsNullOrWhiteSpace(rawMin) ? null : rawMin.Trim();
        var max = string.IsNullOrWhiteSpace(rawMax) ? null : rawMax.Trim();
        if (min is null && max is null) return (null, null, null);
        if (min is { Length: > MaxTextLength } || max is { Length: > MaxTextLength })
            return (null, null, $"最小值/最大值最多 {MaxTextLength} 个字符。");

        var numeric = IsNumericType(dataType);
        var date = IsDateType(dataType);
        if (!numeric && !date)
            return (null, null, "只有数值或日期字段可以设置最小值/最大值。");

        if (numeric)
        {
            decimal lower = decimal.MinValue, upper = decimal.MaxValue;
            if (min is not null && !decimal.TryParse(min, NumberStyles.Number, CultureInfo.InvariantCulture, out lower))
                return (null, null, "最小值必须是数值，如 0 或 12.5。");
            if (max is not null && !decimal.TryParse(max, NumberStyles.Number, CultureInfo.InvariantCulture, out upper))
                return (null, null, "最大值必须是数值，如 100 或 9999.99。");
            if (lower > upper) return (null, null, "最小值不能大于最大值。");
            return (
                min is null ? null : lower.ToString(CultureInfo.InvariantCulture),
                max is null ? null : upper.ToString(CultureInfo.InvariantCulture),
                null);
        }

        DateTime lowerDate = DateTime.MinValue, upperDate = DateTime.MaxValue;
        if (min is not null && !DateTime.TryParse(min, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out lowerDate))
            return (null, null, "最小值必须是日期，如 2026-01-01。");
        if (max is not null && !DateTime.TryParse(max, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out upperDate))
            return (null, null, "最大值必须是日期，如 2026-12-31。");
        if (lowerDate > upperDate) return (null, null, "最小值不能大于最大值。");
        return (
            min is null ? null : FormatDate(lowerDate, dataType),
            max is null ? null : FormatDate(upperDate, dataType),
            null);
    }

    private static string FormatDate(DateTime value, string? dataType)
    {
        var type = (dataType ?? string.Empty).Trim().ToLowerInvariant();
        if (type == "date") return value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        return value.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
    }
}

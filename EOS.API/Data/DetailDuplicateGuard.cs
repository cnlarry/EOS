using System.Globalization;
using EOS.API.Models;

namespace EOS.API.Data;

/// <summary>
/// 明细重复行守卫（与前端 formValidation.validateDetailRows 同口径）：
/// 同一明细表内「全部可见且用户可写」的字段值相同即重复——
/// 虚拟/只读/服务端填充/隐藏列不参与；完全空白或仅含默认值的新行不参与；
/// 数值按规范化值比较、布尔假值等于空值。错误定位到后一行首个可写字段。
/// </summary>
internal static class DetailDuplicateGuard
{
    private static bool IsWritable(FormFieldDefinition field) =>
        field.IsVisible && !field.IsReadonly && !field.ServerFilled && !field.DisplayOnly && !field.IsVirtual;

    private static string Normalize(FormFieldDefinition field, object? value)
    {
        if (value is null) return string.Empty;
        var type = (field.DataType ?? string.Empty).ToLowerInvariant();
        if (type.Contains("bit", StringComparison.Ordinal))
        {
            if (value is bool flag) return flag ? "1" : string.Empty;
            var text = Convert.ToString(value, CultureInfo.InvariantCulture)?.Trim() ?? string.Empty;
            return text == "1" || text.Equals("true", StringComparison.OrdinalIgnoreCase) || text == "是" ? "1" : string.Empty;
        }
        if (type.Contains("int", StringComparison.Ordinal) || type.Contains("decimal", StringComparison.Ordinal)
            || type.Contains("numeric", StringComparison.Ordinal) || type.Contains("money", StringComparison.Ordinal))
        {
            if (value is decimal number) return number.ToString("G29", CultureInfo.InvariantCulture);
            var text = Convert.ToString(value, CultureInfo.InvariantCulture)?.Trim() ?? string.Empty;
            return decimal.TryParse(text, NumberStyles.Number, CultureInfo.InvariantCulture, out var parsed)
                ? parsed.ToString("G29", CultureInfo.InvariantCulture)
                : text;
        }
        if (type.Contains("float", StringComparison.Ordinal) || type.Contains("real", StringComparison.Ordinal))
        {
            if (value is double number) return number.ToString("G17", CultureInfo.InvariantCulture);
            var text = Convert.ToString(value, CultureInfo.InvariantCulture)?.Trim() ?? string.Empty;
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)
                ? parsed.ToString("G17", CultureInfo.InvariantCulture)
                : text;
        }
        if (value is DateTime moment) return moment.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
        return Convert.ToString(value, CultureInfo.InvariantCulture)?.Trim() ?? string.Empty;
    }

    private static string DefaultNormalized(FormFieldDefinition field)
    {
        if (string.IsNullOrWhiteSpace(field.DefaultValue)) return string.Empty;
        if (RecordPayloadValidator.IsTodayDefault(field.DataType, field.DefaultValue))
            return Normalize(field, DateTime.Today);
        return RecordPayloadValidator.TryConvert(field.DataType, field.DefaultValue, out var value)
            ? Normalize(field, value)
            : string.Empty;
    }

    private static bool IsDefaultOnly(IReadOnlyList<FormFieldDefinition> writable, IReadOnlyDictionary<string, object?> row)
    {
        foreach (var field in writable)
        {
            row.TryGetValue(field.Key, out var value);
            var normalized = Normalize(field, value);
            if (normalized.Length == 0) continue;
            var defaultValue = DefaultNormalized(field);
            if (defaultValue.Length > 0 && string.Equals(normalized, defaultValue, StringComparison.Ordinal)) continue;
            return false;
        }
        return true;
    }

    public static FieldError? FindDuplicate(
        IReadOnlyList<FormFieldDefinition> fields,
        IReadOnlyList<IReadOnlyDictionary<string, object?>> rows)
    {
        var writable = fields.Where(IsWritable).ToList();
        if (writable.Count == 0 || rows.Count < 2) return null;
        var seen = new Dictionary<string, int>(StringComparer.Ordinal);
        for (var index = 0; index < rows.Count; index++)
        {
            if (IsDefaultOnly(writable, rows[index])) continue;
            var key = string.Join('\u0001', writable.Select(field =>
            {
                rows[index].TryGetValue(field.Key, out var value);
                return Normalize(field, value);
            }));
            if (seen.TryAdd(key, index)) continue;
            return new FieldError(writable[0].Key, "明细表资料重复。", "DF_VERIFY_DUPLICATE", index);
        }
        return null;
    }
}

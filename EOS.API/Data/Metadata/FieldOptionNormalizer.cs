using System.Text.Encodings.Web;
using System.Text.Json;

namespace EOS.API.Data.Metadata;

/// <summary>
/// 字段保存时校验并规范化 FIELDS.FORM_OPTIONS：能救的写法改成标准写法，救不了的拒绝（返回错误文案）。
/// 支持的写法：旧 KEY=VALUE;KEY=VALUE（保留标签末尾 <c>!</c> 禁用语义）、纯值列表、JSON 对象映射。
/// 读取侧由 <see cref="FieldOptionParser"/> 容错解析，两侧共用同一套写法口径。
/// </summary>
internal static class FieldOptionNormalizer
{
    private static readonly char[] PureSeparators = [',', ';'];

    private static readonly JsonSerializerOptions MapJsonOptions = new()
    {
        // 元数据是配置文本，不是 HTML：中文标签按原样落库，不转成 \uXXXX。
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    internal static (string? Value, string? Error) Normalize(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return (null, null);
        var text = raw.Trim();
        if (AreaFieldOptions.TryParse(text, out _)) return (text, null);
        if (text.StartsWith('{'))
        {
            if (TryReadObject(text, out var document)) return NormalizeMap(document);
            var repaired = FieldOptionParser.RepairQuotes(text);
            if (!string.Equals(repaired, text, StringComparison.Ordinal) && TryReadObject(repaired, out var repairedDocument))
                return NormalizeMap(repairedDocument);
            return (null, "下拉选项不是合法的 KEY:VALUE 映射：请检查引号与逗号，或改用 值1,值2,值3 或 KEY=标签;KEY=标签。");
        }
        if (text.StartsWith('['))
            return (null, "下拉选项的 KEY:VALUE 映射必须是 JSON 对象，如 {\"0\":\"周日\"}。");
        if (text.Contains('=')) return NormalizeLegacy(text);
        var values = text.Split(PureSeparators, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        return values.Length == 0 ? (null, null) : (string.Join(';', values), null);
    }

    private static (string? Value, string? Error) NormalizeLegacy(string text)
    {
        var values = new HashSet<string>(StringComparer.Ordinal);
        var parts = new List<string>();
        foreach (var part in text.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = part.IndexOf('=');
            if (eq < 0) return (null, $"下拉选项写法无效：{part}（应为 KEY=标签）。");
            if (eq == 0) return (null, "下拉选项的 KEY 不能为空。");
            var value = part[..eq].Trim();
            var label = part[(eq + 1)..].Trim();
            if (value.Length == 0) return (null, "下拉选项的 KEY 不能为空。");
            if (label.Length == 0) return (null, $"下拉选项「{value}」的显示文本不能为空。");
            if (!values.Add(value)) return (null, $"下拉选项的 KEY 重复：{value}。");
            // 保留可见但不可选的 ! 后缀；只统一去空白
            var disabled = label.EndsWith('!');
            var labelText = disabled ? label[..^1].TrimEnd() : label;
            if (labelText.Length == 0) return (null, $"下拉选项「{value}」的显示文本不能为空。");
            parts.Add($"{value}={labelText}{(disabled ? "!" : string.Empty)}");
        }
        return parts.Count == 0 ? (null, null) : (string.Join(';', parts), null);
    }

    private static (string? Value, string? Error) NormalizeMap(JsonDocument document)
    {
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return (null, "下拉选项的 KEY:VALUE 映射必须是 JSON 对象，如 {\"0\":\"周日\"}。");
            var map = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var property in root.EnumerateObject())
            {
                var key = property.Name.Trim();
                if (key.Length == 0) return (null, "下拉选项的 KEY 不能为空。");
                if (map.ContainsKey(key)) return (null, $"下拉选项的 KEY 重复：{key}。");
                if (property.Value.ValueKind is JsonValueKind.Object or JsonValueKind.Array)
                    return (null, $"下拉选项的显示文本必须是字符串：{key}。");
                var label = property.Value.ValueKind switch
                {
                    JsonValueKind.String => property.Value.GetString()?.Trim(),
                    JsonValueKind.Null => null,
                    _ => property.Value.ToString().Trim(),
                };
                map[key] = string.IsNullOrEmpty(label) ? key : label;
            }
            if (map.Count == 0) return (null, "下拉选项的 KEY:VALUE 映射不能为空。");
            return (JsonSerializer.Serialize(map, MapJsonOptions), null);
        }
    }

    private static bool TryReadObject(string text, out JsonDocument document)
    {
        try
        {
            document = JsonDocument.Parse(text);
            return true;
        }
        catch (JsonException)
        {
            document = null!;
            return false;
        }
    }
}

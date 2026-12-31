using System.Text.Json;
using EOS.API.Models;

namespace EOS.API.Data.Metadata;

/// <summary>
/// FIELDS.FORM_OPTIONS 的唯一读入口（容错解析）：
/// <list type="bullet">
///   <item>旧写法 KEY=VALUE;KEY=VALUE，标签末尾 <c>!</c> 表示可见但不可选；</item>
///   <item>纯值列表 值1,值2,值3 / 值1;值2;值3，值与显示文本相同；</item>
///   <item>JSON 对象映射 {"0":"周日","1":"周一"}，KEY 落库、VALUE 显示；中文弯引号在整串非合法 JSON 时纠正。</item>
/// </list>
/// 读取侧保持容错，写坏的写法自动兜底不抛错；写法规范化由 <see cref="FieldOptionNormalizer"/> 在字段保存时做。
/// </summary>
internal static class FieldOptionParser
{
    private static readonly char[] PureSeparators = [',', ';'];

    internal static IReadOnlyList<FormOptionItem> Parse(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return [];
        var text = raw.Trim();
        if (AreaFieldOptions.TryParse(text, out _)) return [];
        if (text.StartsWith('{'))
        {
            if (TryParseMap(text, out var mapped)) return mapped;
            var repaired = RepairQuotes(text);
            if (!string.Equals(repaired, text, StringComparison.Ordinal) && TryParseMap(repaired, out var fixedMap))
                return fixedMap;
            // 仍不是合法 JSON：整串作为一个选项，让配置错误原样可见
            return [new FormOptionItem(text, text)];
        }
        // 旧写法（含 '='）走 KEY=VALUE；兼容既有容错：缺 '=' 或空值/空标签的项跳过
        if (text.Contains('=')) return ParseLegacy(text);
        return ParsePure(text);
    }

    internal static string[] ParseValues(string? raw) => Parse(raw).Select(option => option.Value).ToArray();

    private static IReadOnlyList<FormOptionItem> ParseLegacy(string raw)
    {
        var options = new List<FormOptionItem>();
        foreach (var part in raw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            var value = part[..eq].Trim();
            var label = part[(eq + 1)..].Trim();
            var disabled = label.EndsWith('!');
            if (disabled) label = label[..^1].TrimEnd();
            if (value.Length == 0 || label.Length == 0) continue;
            options.Add(new FormOptionItem(value, label, disabled));
        }
        return options;
    }

    private static IReadOnlyList<FormOptionItem> ParsePure(string raw)
    {
        return raw.Split(PureSeparators, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(value => new FormOptionItem(value, value))
            .ToArray();
    }

    private static bool TryParseMap(string text, out IReadOnlyList<FormOptionItem> options)
    {
        options = [];
        try
        {
            using var document = JsonDocument.Parse(text);
            if (document.RootElement.ValueKind != JsonValueKind.Object) return false;
            var parsed = new List<FormOptionItem>();
            foreach (var property in document.RootElement.EnumerateObject())
            {
                var value = property.Name.Trim();
                if (value.Length == 0) continue;
                var label = property.Value.ValueKind switch
                {
                    JsonValueKind.String => property.Value.GetString()?.Trim(),
                    JsonValueKind.Null => null,
                    JsonValueKind.Object or JsonValueKind.Array => null,
                    _ => property.Value.ToString().Trim(),
                };
                parsed.Add(new FormOptionItem(value, string.IsNullOrEmpty(label) ? value : label));
            }
            if (parsed.Count == 0) return false;
            options = parsed;
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    internal static string RepairQuotes(string text) => text.Replace('“', '"').Replace('”', '"');
}

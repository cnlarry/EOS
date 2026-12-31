using System.Text.Json;

namespace EOS.API.Data.Metadata;

/// <summary>
/// FIELDS.FORM_OPTIONS 中的通用区划控件配置：
/// {"control":"area","nameField":"REGION_NAME","requireFull":true,"levels":3}。
/// 这是控件配置而非选项列表：FieldOptionParser 对它返回空选项，FieldOptionNormalizer 原样保留。
/// </summary>
internal sealed record AreaFieldOptions(string? NameField, int MaxLevel, bool RequireFull)
{
    public static bool TryParse(string? raw, out AreaFieldOptions options)
    {
        options = default!;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        try
        {
            using var document = JsonDocument.Parse(raw.Trim());
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("control", out var control)
                || control.ValueKind != JsonValueKind.String
                || !string.Equals(control.GetString(), "area", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            string? nameField = null;
            var maxLevel = 3;
            var requireFull = false;
            if (root.TryGetProperty("nameField", out var nameElement) && nameElement.ValueKind == JsonValueKind.String)
                nameField = nameElement.GetString();
            if (root.TryGetProperty("levels", out var levelElement) && levelElement.ValueKind == JsonValueKind.Number
                && levelElement.TryGetInt32(out var levels))
                maxLevel = Math.Clamp(levels, 1, 3);
            if (root.TryGetProperty("requireFull", out var fullElement)
                && fullElement.ValueKind is JsonValueKind.True or JsonValueKind.False)
                requireFull = fullElement.GetBoolean();
            options = new AreaFieldOptions(nameField, maxLevel, requireFull);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}

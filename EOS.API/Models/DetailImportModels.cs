namespace EOS.API.Models;

public sealed record DetailImportValidateRequest(
    IReadOnlyList<string> Columns,
    IReadOnlyList<string?> Mapping,
    IReadOnlyList<IReadOnlyList<string>> Rows,
    IReadOnlyDictionary<string, string?>? MasterValues = null,
    string? TableId = null);

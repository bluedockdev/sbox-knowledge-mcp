using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Facepunch.AssemblySchema;

var schemaPageUrl = "https://sbox.game/api/schema";
var outputDir = Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "index");

if (args is ["--snapshot", var inputFile, var targetDirectory, var sourceUrl])
{
    Directory.CreateDirectory(targetDirectory);
    await BuildIndex(await File.ReadAllBytesAsync(inputFile), sourceUrl, targetDirectory);
    return 0;
}

Directory.CreateDirectory(outputDir);

using var http = new HttpClient();
http.DefaultRequestHeaders.Add("User-Agent", "sbox-knowledge-mcp/1.0");
http.Timeout = TimeSpan.FromSeconds(60);

string? apiJsonUrl = null;

// Manual override via command-line arg
if (args.Length >= 1)
{
    apiJsonUrl = args[0];
    if (!apiJsonUrl.StartsWith("http"))
    {
        Console.WriteLine($"Reading local file: {apiJsonUrl}");
        var bytes = await File.ReadAllBytesAsync(apiJsonUrl);
        await BuildIndex(bytes, apiJsonUrl, outputDir);
        return 0;
    }
}

// Try common URL patterns
if (apiJsonUrl == null)
{
    string[] candidates = [
        "https://asset.party/api/schema/download",
        "https://sbox.game/api/schema/download",
        "https://sbox.game/api/schema/export",
        "https://files.facepunch.com/schema/api.json",
    ];

    foreach (var candidate in candidates)
    {
        try
        {
            var resp = await http.GetAsync(candidate, HttpCompletionOption.ResponseHeadersRead);
            if (resp.IsSuccessStatusCode &&
                resp.Content.Headers.ContentType?.MediaType?.Contains("json") == true)
            {
                apiJsonUrl = candidate;
                break;
            }
        }
        catch { }
    }
}

// Attempt to extract URL from page source
if (apiJsonUrl == null)
{
    try
    {
        var pageHtml = await http.GetStringAsync(schemaPageUrl);
        var match = Regex.Match(pageHtml, @"https?://[^""'\s<>]+api[^""'\s<>]*\.json[^""'\s<>]*");
        if (match.Success)
            apiJsonUrl = match.Value;
    }
    catch (Exception ex)
    {
        Console.Error.WriteLine($"Failed to fetch schema page: {ex.Message}");
    }
}

if (apiJsonUrl == null)
{
    Console.Error.WriteLine("Could not automatically find the api.json download URL.");
    Console.Error.WriteLine("The page uses client-side rendering (Blazor).");
    Console.Error.WriteLine();
    Console.Error.WriteLine("Please visit https://sbox.game/api/schema in a browser,");
    Console.Error.WriteLine("click 'Download api.json', then run:");
    Console.Error.WriteLine("  dotnet run -- <path-to-downloaded-file>");
    Console.Error.WriteLine();
    Console.Error.WriteLine("Or provide a direct URL:");
    Console.Error.WriteLine("  dotnet run -- <url-to-api-json>");
    return 1;
}

Console.WriteLine($"Downloading api.json from: {apiJsonUrl}");
var json = await http.GetByteArrayAsync(apiJsonUrl);
await BuildIndex(json, apiJsonUrl, outputDir);
return 0;

static async Task BuildIndex(byte[] rawJson, string sourceUrl, string outputDir)
{
    var jsonOpts = new JsonSerializerOptions
    {
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    Console.WriteLine($"Deserializing ({rawJson.Length:N0} bytes)...");
    var schema = JsonSerializer.Deserialize<Schema>(
        System.Text.Encoding.UTF8.GetString(rawJson), jsonOpts);

    if (schema == null)
    {
        throw new InvalidDataException("Failed to deserialize schema.");
    }

    Console.WriteLine($"Rebuilding schema ({schema.Types.Count} types)...");
    schema.Rebuild();

    Console.WriteLine("Stripping non-public members...");
    schema.StripNonPublic(keepProtected: true);

    var writeOpts = new JsonSerializerOptions
    {
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    // types.json
    Console.WriteLine("Building types.json...");
    var typesOutput = schema.Types
        .OrderBy(t => t.Namespace).ThenBy(t => t.Name)
        .Select(type => new
        {
            FullName = type.FullName, Name = type.Name, Namespace = type.Namespace,
            BaseType = type.BaseType,
            IsPublic = type.IsPublic, IsStatic = type.IsStatic,
            IsAttribute = type.IsAttribute, IsClass = type.IsClass,
            IsInterface = type.IsInterface, IsAbstract = type.IsAbstract,
            IsSealed = type.IsSealed, IsEnum = type.IsEnum,
            IsValueType = type.IsValueType,
            Group = type.Group, Assembly = type.Assembly,
            DocId = type.DocumentationId,
            Documentation = type.Documentation != null ? new
            {
                type.Documentation.Summary, type.Documentation.Remarks,
                Return = type.Documentation.Return,
                Params = type.Documentation.Params,
                Examples = type.Documentation.Examples,
            } : null,
            Attributes = type.Attributes?.Select(a => new
            {
                a.FullName, ConstructorArguments = a.ConstructorArguments
            }).ToList(),
            Methods = type.Methods?.Select(m => new
            {
                m.FullName, m.Name, ReturnType = m.ReturnType,
                m.IsPublic, m.IsProtected, m.IsStatic,
                m.IsVirtual, m.IsOverride, m.IsExtension,
                m.DeclaringType, DocId = m.DocumentationId,
                Documentation = m.Documentation != null ? new
                {
                    m.Documentation.Summary, m.Documentation.Remarks,
                    Return = m.Documentation.Return,
                    Params = m.Documentation.Params,
                    Examples = m.Documentation.Examples,
                } : null,
                Attributes = m.Attributes?.Select(a => new
                {
                    a.FullName, ConstructorArguments = a.ConstructorArguments
                }).ToList(),
                Parameters = m.Parameters?.Select(p => new
                {
                    p.Name, Out = p.IsOut, In = p.IsIn, Ref = p.IsRef,
                    Type = p.ParameterType, Default = p.DefaultValue,
                }).ToList(),
            }).ToList(),
            Constructors = type.Constructors?.Select(c => new
            {
                c.FullName, c.Name, c.IsPublic, c.IsStatic,
                c.DeclaringType, DocId = c.DocumentationId,
                Parameters = c.Parameters?.Select(p => new
                {
                    p.Name, Type = p.ParameterType, Default = p.DefaultValue,
                }).ToList(),
            }).ToList(),
            Properties = type.Properties?.Select(p => new
            {
                p.FullName, p.Name, ReturnType = p.PropertyType,
                p.IsPublic, p.IsProtected, p.IsStatic,
                p.IsVirtual, p.IsOverride, p.DeclaringType,
                DocId = p.DocumentationId,
                Documentation = p.Documentation != null ? new
                {
                    p.Documentation.Summary, p.Documentation.Remarks,
                    Return = p.Documentation.Return,
                    Params = p.Documentation.Params,
                    Examples = p.Documentation.Examples,
                } : null,
                Attributes = p.Attributes?.Select(a => new
                {
                    a.FullName, ConstructorArguments = a.ConstructorArguments
                }).ToList(),
            }).ToList(),
            Fields = type.Fields?.Select(f => new
            {
                f.FullName, f.Name, FieldType = f.FieldType,
                f.IsPublic, f.IsProtected, f.IsStatic,
                f.DeclaringType, DocId = f.DocumentationId,
                Documentation = f.Documentation != null ? new
                {
                    f.Documentation.Summary, f.Documentation.Remarks,
                    Return = f.Documentation.Return,
                    Params = f.Documentation.Params,
                    Examples = f.Documentation.Examples,
                } : null,
                Attributes = f.Attributes?.Select(a => new
                {
                    a.FullName, ConstructorArguments = a.ConstructorArguments
                }).ToList(),
            }).ToList(),
        }).ToList();

    var typesPath = Path.Combine(outputDir, "types.json");
    await File.WriteAllTextAsync(typesPath, JsonSerializer.Serialize(typesOutput, writeOpts));
    Console.WriteLine($"Wrote {typesOutput.Count} types to {typesPath}");

    // index.json
    Console.WriteLine("Building search index...");
    var searchIndex = new List<object>();
    var attributeIndex = new List<object>();
    var typeIndex = new Dictionary<string, object>();

    foreach (var type in schema.Types)
    {
        typeIndex[type.FullName] = new Dictionary<string, object?>
        {
            ["FullName"] = type.FullName, ["Name"] = type.Name,
            ["Namespace"] = type.Namespace, ["BaseType"] = type.BaseType,
            ["Summary"] = type.Documentation?.Summary,
            ["IsClass"] = type.IsClass, ["IsInterface"] = type.IsInterface,
            ["IsEnum"] = type.IsEnum, ["IsStruct"] = type.IsValueType && !type.IsEnum,
            ["Group"] = type.Group, ["Assembly"] = type.Assembly,
            ["DocId"] = type.DocumentationId,
        };

        searchIndex.Add(new
        {
            id = type.FullName, kind = "type",
            tokens = Tokenize($"{type.FullName} {type.Name} {type.Namespace} {type.Documentation?.Summary}")
        });

        if (type.Attributes != null)
            foreach (var a in type.Attributes)
                attributeIndex.Add(new { id = type.FullName, attribute = a.FullName, targetType = type.FullName });

        if (type.Methods != null)
            foreach (var m in type.Methods)
            {
                var paramText = string.Join(" ", m.Parameters?.Select(p => $"{p.Name} {p.ParameterType}") ?? []);
                searchIndex.Add(new { id = m.FullName, kind = "method", tokens = Tokenize($"{m.FullName} {m.Name} {m.Documentation?.Summary} {m.ReturnType} {paramText}") });
                if (m.Attributes != null)
                    foreach (var a in m.Attributes)
                        attributeIndex.Add(new { id = m.FullName, attribute = a.FullName, targetType = type.FullName });
            }

        if (type.Constructors != null)
            foreach (var c in type.Constructors)
            {
                var paramText = string.Join(" ", c.Parameters?.Select(p => $"{p.Name} {p.ParameterType}") ?? []);
                searchIndex.Add(new { id = c.FullName, kind = "constructor", tokens = Tokenize($"{c.FullName} constructor {type.Name} {paramText}") });
            }

        if (type.Properties != null)
            foreach (var p in type.Properties)
            {
                searchIndex.Add(new { id = p.FullName, kind = "property", tokens = Tokenize($"{p.FullName} {p.Name} {p.PropertyType} {p.Documentation?.Summary}") });
                if (p.Attributes != null)
                    foreach (var a in p.Attributes)
                        attributeIndex.Add(new { id = p.FullName, attribute = a.FullName, targetType = type.FullName });
            }

        if (type.Fields != null)
            foreach (var f in type.Fields)
            {
                searchIndex.Add(new { id = f.FullName, kind = "field", tokens = Tokenize($"{f.FullName} {f.Name} {f.FieldType} {f.Documentation?.Summary}") });
                if (f.Attributes != null)
                    foreach (var a in f.Attributes)
                        attributeIndex.Add(new { id = f.FullName, attribute = a.FullName, targetType = type.FullName });
            }
    }

    int memberCount = searchIndex.Count - typeIndex.Count;

    var indexOutput = new
    {
        version = "1.0.0",
        builtAt = DateTime.UtcNow.ToString("O"),
        sourceUrl,
        types = typeIndex,
        searchIndex,
        attributeIndex,
        typeCount = typeIndex.Count,
        memberCount,
    };

    await File.WriteAllTextAsync(
        Path.Combine(outputDir, "index.json"),
        JsonSerializer.Serialize(indexOutput, writeOpts));
    Console.WriteLine($"Wrote index ({typeIndex.Count} types, {memberCount} members)");
    Console.WriteLine("Done!");
}

static List<string> Tokenize(string? text)
{
    return (text ?? "")
        .ToLowerInvariant()
        .Split([' ', '.', ',', '(', ')', '{', '}', '[', ']', '<', '>', ';', ':', '-', '_',
                '=', '+', '*', '/', '\\', '|', '&', '!', '?', '\'', '"', '\n', '\r', '\t'])
        .Where(t => t.Length >= 2)
        .Distinct()
        .ToList();
}

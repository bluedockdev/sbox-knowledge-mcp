using System.Text.Json;
using System.Text.Json.Serialization;

if (args is not [var requestFile, var outputFile])
{
    Console.Error.WriteLine("Usage: InstalledApi <input.json> <output.json>");
    return 2;
}

var request = JsonSerializer.Deserialize<AssemblyInput[]>(File.ReadAllText(requestFile))!;
var enums = MetadataApi.EnumTypes(request);
using var output = File.Create(outputFile);
using var writer = new Utf8JsonWriter(output);
var options = new JsonSerializerOptions
{
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
};
writer.WriteStartArray();
foreach (var input in request) MetadataApi.Write(input, writer, options, enums);
writer.WriteEndArray();
return 0;
